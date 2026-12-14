/**
 * Unified loopback Streamable-HTTP MCP proxy (`mcode-desktop`) shared by all 5
 * agent providers (Claude CLI / Pi / OpenCode / Codex / Antigravity ACP).
 *
 * Pure Node (no direct Electron imports) — Electron-specific behaviors
 * (screenshot saving, event push, App gate) are injected via callbacks so
 * automated smoke tests can run this exact HTTP server end-to-end.
 *
 * Routing:
 *   - `POST /<token>/s/<sessionId>`  → per-session providers (Claude / Pi / ACP)
 *   - `POST /<token>/p/<providerId>` → process-shared providers (Codex / OpenCode),
 *     resolved dynamically via the provider's active turn registry.
 *   - `GET` → 405, `DELETE` → 204, notifications → 202 (same stateless Streamable
 *     HTTP contract as `hostMcpHttp.ts`).
 */
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { DesktopActiveTaskInfo, DesktopEvent } from "@contracts/ipc";
import type { ApprovalRequest, ProviderApprovalDecision } from "@contracts/provider";
import type { PermissionMode } from "@contracts/runtime";
import {
  CuaDriverClient,
  type CuaDriverLogger,
  type McpCallToolResult,
} from "./cuaDriverClient.js";
import {
  classifyDesktopTool,
  isSelfMcodeTarget,
  WindowTargetIndex,
  type DesktopToolRisk,
  type ResolvedDesktopTarget,
} from "./desktopToolPolicy.js";

const DEFAULT_PROTOCOL_VERSION = "2025-06-18";
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const SERVER_INSTRUCTIONS =
  "Mcode desktop computer-use proxy (backed by cua-driver). " +
  "NEVER steal the user's physical mouse or foreground focus unnecessarily: " +
  "(1) For web browsing / page automation, prefer Mcode's built-in `browser` MCP tools " +
  "(including `backend:\"chrome\"` when mcode-connector is paired), which run purely via CDP without moving the mouse. " +
  "(2) When automating an external Chrome/Edge window via mcode-desktop, ALWAYS use the background CDP browser tools first " +
  "(`get_browser_state` → `browser_prepare` if needed → `browser_navigate` / `browser_click` / `browser_type` / `browser_pointer`) " +
  "instead of `get_window_state` pixel clicks, `Ctrl+L`, or `delivery_mode:\"foreground\"`. " +
  "(3) For native desktop apps, inspect via `list_windows`/`get_window_state`, act by `element_token` with default `delivery_mode:\"background\"`, " +
  "and ONLY escalate to `delivery_mode:\"foreground\"`, `bring_to_front`, or `scope:\"desktop\"` after a real `background_unavailable` refusal. " +
  "Never attempt to automate Mcode's own window.";

export interface DesktopSessionBinding {
  sessionId: string;
  providerId: string;
  cwd: string;
  getPermissionMode: () => PermissionMode | undefined;
  getTurnNumber: () => number | undefined;
  requestApproval?: (req: ApprovalRequest) => Promise<ProviderApprovalDecision>;
  onImage?: (info: { toolCallId: string; data: string; mimeType: "image/png" }) => void;
}

export interface DesktopMcpHostDeps {
  client: CuaDriverClient;
  gateAction: (params: {
    sessionId: string;
    toolName: string;
    args: Record<string, unknown>;
    risk: DesktopToolRisk;
    target: ResolvedDesktopTarget;
    mode: PermissionMode | undefined;
    requestApproval?: (req: ApprovalRequest) => Promise<ProviderApprovalDecision>;
  }) => Promise<{ allow: boolean; reason?: string }>;
  onScreenshot?: (info: {
    sessionId: string;
    turnNumber?: number;
    toolName: string;
    data: string;
    mimeType: string;
  }) => void;
  onEvent?: (ev: DesktopEvent) => void;
  selfPid?: number;
  log?: CuaDriverLogger;
}

const NOOP_LOG: CuaDriverLogger = {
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
  });
  res.end(payload);
}

export class DesktopMcpHost {
  private deps: DesktopMcpHostDeps;
  private log: CuaDriverLogger;
  private server: Server | null = null;
  private port = 0;
  private token = "";
  private sessions = new Map<string, DesktopSessionBinding>();
  private activeProviderSession = new Map<string, string>();
  private targetIndex = new WindowTargetIndex();
  private emergencyStopped = false;
  private activeTask: DesktopActiveTaskInfo | null = null;
  private inflightControllers = new Set<AbortController>();

  constructor(deps: DesktopMcpHostDeps) {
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
      throw new Error("DesktopMcpHost failed to bind loopback port");
    }
    this.server = server;
    this.port = addr.port;
    this.log.info(`DesktopMcpHost listening on 127.0.0.1:${this.port}`);
    return { port: this.port, token: this.token };
  }

  /** Per-session URL for providers that configure MCP per session/transport. */
  async getSessionUrl(sessionId: string): Promise<string> {
    const { port, token } = await this.ensureStarted();
    return `http://127.0.0.1:${port}/${token}/s/${encodeURIComponent(sessionId)}`;
  }

  /** Provider-scoped URL for process-shared providers (Codex / OpenCode). */
  async getProviderUrl(providerId: string): Promise<string> {
    const { port, token } = await this.ensureStarted();
    return `http://127.0.0.1:${port}/${token}/p/${encodeURIComponent(providerId)}`;
  }

  registerSession(binding: DesktopSessionBinding): void {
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

  isEmergencyStopped(): boolean {
    return this.emergencyStopped;
  }

  getActiveTask(): DesktopActiveTaskInfo | null {
    return this.activeTask;
  }

  /** Immediately abort all in-flight desktop actions and block future mutations. */
  async triggerEmergencyStop(): Promise<void> {
    this.emergencyStopped = true;
    for (const ac of this.inflightControllers) {
      try {
        ac.abort();
      } catch {
        /* ignore */
      }
    }
    this.inflightControllers.clear();
    this.activeTask = null;
    await this.deps.client.stop();
    this.deps.onEvent?.({
      type: "activity",
      active: false,
      emergencyStopped: true,
    });
    this.log.warn("DesktopMcpHost: emergency stop triggered");
  }

  resumeFromEmergencyStop(): void {
    this.emergencyStopped = false;
    this.deps.onEvent?.({
      type: "activity",
      active: this.activeTask !== null,
      sessionId: this.activeTask?.sessionId,
      appName: this.activeTask?.appName,
      toolName: this.activeTask?.toolName,
      emergencyStopped: false,
    });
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
    await this.deps.client.stop();
    const srv = this.server;
    this.server = null;
    this.port = 0;
    if (!srv) return;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  private resolveBindingFromPath(urlPath: string): DesktopSessionBinding | null {
    const clean = urlPath.split("?")[0];
    const parts = clean.split("/").filter(Boolean);
    // Expected: [token, "s"|"p", id]
    if (parts.length !== 3 || parts[0] !== this.token) return null;
    const kind = parts[1];
    const id = decodeURIComponent(parts[2]);
    if (kind === "s") {
      return this.sessions.get(id) ?? null;
    }
    if (kind === "p") {
      const sid = this.activeProviderSession.get(id);
      return sid ? (this.sessions.get(sid) ?? null) : null;
    }
    return null;
  }

  private validateRoute(urlPath: string): boolean {
    const clean = urlPath.split("?")[0];
    const parts = clean.split("/").filter(Boolean);
    return parts.length === 3 && parts[0] === this.token && (parts[1] === "s" || parts[1] === "p");
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isLoopbackHost(req.headers.host, this.port)) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }
    const urlPath = req.url ?? "";
    if (!this.validateRoute(urlPath)) {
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
      res.writeHead(405);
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

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      writeJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid JSON-RPC request" },
      });
      return;
    }

    const rpc = body as { id?: unknown; method?: unknown; params?: unknown };
    const isNotification = rpc.id === undefined;
    const method = typeof rpc.method === "string" ? rpc.method : "";

    if (isNotification) {
      res.writeHead(202);
      res.end();
      return;
    }

    try {
      const result = await this.dispatchRpc(urlPath, method, rpc.params);
      writeJson(res, 200, { jsonrpc: "2.0", id: rpc.id, result });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      writeJson(res, 200, {
        jsonrpc: "2.0",
        id: rpc.id,
        error: { code: -32603, message },
      });
    }
  }

  private async dispatchRpc(
    urlPath: string,
    method: string,
    rawParams: unknown,
  ): Promise<unknown> {
    const params =
      rawParams && typeof rawParams === "object" && !Array.isArray(rawParams)
        ? (rawParams as Record<string, unknown>)
        : {};

    switch (method) {
      case "initialize": {
        const clientVersion =
          typeof params.protocolVersion === "string"
            ? params.protocolVersion
            : DEFAULT_PROTOCOL_VERSION;
        const upstreamInstructions = this.deps.client.getCachedInstructions();
        const instructions = upstreamInstructions
          ? `${SERVER_INSTRUCTIONS}\n\n${upstreamInstructions}`
          : SERVER_INSTRUCTIONS;
        return {
          protocolVersion: clientVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "mcode-desktop", version: "1.0.0" },
          instructions,
        };
      }
      case "ping":
        return {};
      case "resources/list":
        return { resources: [] };
      case "prompts/list":
        return { prompts: [] };
      case "tools/list": {
        const tools = await this.deps.client.listTools();
        return { tools };
      }
      case "tools/call": {
        const name = typeof params.name === "string" ? params.name : "";
        const args =
          params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
            ? (params.arguments as Record<string, unknown>)
            : {};
        return await this.handleToolCall(urlPath, name, args);
      }
      default:
        throw new Error(`Unsupported MCP method: ${method}`);
    }
  }

  private async handleToolCall(
    urlPath: string,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<McpCallToolResult> {
    if (!toolName) {
      return { isError: true, content: [{ type: "text", text: "Missing tool name" }] };
    }

    const risk = classifyDesktopTool(toolName, args);
    const target = this.targetIndex.resolveFromArgs(args);

    // L1: Global emergency stop blocks every mutating/high-risk call immediately.
    if (this.emergencyStopped && risk !== "read") {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: "Desktop control is paused by the user's Emergency Stop. Do not retry until the user resumes desktop control.",
          },
        ],
      };
    }

    // Hard red-line: never allow mutating actions against Mcode's own window/process.
    if (risk !== "read" && isSelfMcodeTarget(target, this.deps.selfPid)) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: "Blocked by Mcode security policy: desktop automation cannot target Mcode's own window or process.",
          },
        ],
      };
    }

    const binding = this.resolveBindingFromPath(urlPath);

    // L2 + L3: Approval / App allowlist gate.
    const gate = await this.deps.gateAction({
      sessionId: binding?.sessionId ?? "unknown",
      toolName,
      args,
      risk,
      target,
      mode: binding?.getPermissionMode(),
      requestApproval: binding?.requestApproval,
    });
    if (!gate.allow) {
      return {
        isError: true,
        content: [{ type: "text", text: gate.reason ?? `Desktop action "${toolName}" denied.` }],
      };
    }

    // Re-check emergency stop after awaiting approval (user might have hit Stop while dialog was open).
    if (this.emergencyStopped && risk !== "read") {
      return {
        isError: true,
        content: [{ type: "text", text: "Desktop control was stopped while awaiting approval." }],
      };
    }

    const ac = new AbortController();
    this.inflightControllers.add(ac);

    if (risk !== "read") {
      this.activeTask = {
        sessionId: binding?.sessionId ?? "unknown",
        appName: target.appName,
        toolName,
        startedAt: Date.now(),
      };
      this.deps.onEvent?.({
        type: "activity",
        active: true,
        sessionId: binding?.sessionId,
        appName: target.appName,
        toolName,
        emergencyStopped: this.emergencyStopped,
      });
    }

    try {
      const result = await this.deps.client.callTool(toolName, args, { signal: ac.signal });

      // Refresh window/token → appName cache from read responses.
      if (risk === "read" && !result.isError) {
        this.targetIndex.ingestToolResult(toolName, args, result.content);
      }

      // Persist & surface any returned screenshots into Mcode's inline image pipeline.
      if (binding && Array.isArray(result.content)) {
        for (const block of result.content) {
          if (
            block &&
            block.type === "image" &&
            typeof block.data === "string" &&
            block.data.length > 0
          ) {
            const mimeType = typeof block.mimeType === "string" ? block.mimeType : "image/png";
            this.deps.onScreenshot?.({
              sessionId: binding.sessionId,
              turnNumber: binding.getTurnNumber(),
              toolName,
              data: block.data,
              mimeType,
            });
            if (mimeType === "image/png") {
              binding.onImage?.({
                toolCallId: `desktop-${Date.now()}`,
                data: block.data,
                mimeType: "image/png",
              });
            }
          }
        }
      }

      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        isError: true,
        content: [{ type: "text", text: `mcode-desktop error (${toolName}): ${msg}` }],
      };
    } finally {
      this.inflightControllers.delete(ac);
      if (risk !== "read") {
        this.activeTask = null;
        this.deps.onEvent?.({
          type: "activity",
          active: false,
          emergencyStopped: this.emergencyStopped,
        });
      }
    }
  }
}
