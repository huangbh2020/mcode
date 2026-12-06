#!/usr/bin/env node
/**
 * Fake `cua-driver` binary for headless smoke tests of CuaDriverClient +
 * DesktopMcpHost. Supports `--version` and `mcp` (NDJSON stdio JSON-RPC 2.0).
 */
import * as readline from "node:readline";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("cua-driver 0.73.1\n");
  process.exit(0);
}

const TOOLS = [
  {
    name: "list_windows",
    description: "List visible desktop windows",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_window_state",
    description: "Get accessibility tree + screenshot of a window",
    inputSchema: { type: "object", properties: { window_id: { type: "string" } } },
  },
  {
    name: "click",
    description: "Click a UI element",
    inputSchema: {
      type: "object",
      properties: {
        element_token: { type: "string" },
        window_id: { type: "string" },
        app: { type: "string" },
      },
    },
  },
  {
    name: "hotkey",
    description: "Press a keyboard shortcut",
    inputSchema: {
      type: "object",
      properties: {
        keys: { type: "array", items: { type: "string" } },
        app: { type: "string" },
      },
    },
  },
  {
    name: "kill_app",
    description: "Terminate an application",
    inputSchema: { type: "object", properties: { app: { type: "string" } } },
  },
  {
    name: "screenshot",
    description: "Capture window screenshot",
    inputSchema: { type: "object", properties: { window_id: { type: "string" } } },
  },
  {
    name: "future_unknown_tool",
    description: "Simulated newly-added upstream tool",
    inputSchema: { type: "object", properties: { app: { type: "string" } } },
  },
];

// 1x1 transparent PNG in base64
const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (req.id === undefined) return; // notification

  const reply = (result) => {
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result })}\n`);
  };

  if (req.method === "initialize") {
    reply({
      protocolVersion: req.params?.protocolVersion ?? "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "fake-cua-driver", version: "0.73.1" },
    });
    return;
  }
  if (req.method === "tools/list") {
    reply({ tools: TOOLS });
    return;
  }
  if (req.method === "tools/call") {
    const name = req.params?.name;
    const callArgs = req.params?.arguments ?? {};
    if (name === "list_windows") {
      reply({
        content: [
          {
            type: "text",
            text: JSON.stringify([
              { window_id: "win-101", app_name: "Notepad", title: "notes.txt - Notepad", pid: 4242 },
              { window_id: "win-self", app_name: "Mcode", title: "Mcode — workspace", pid: 99999 },
            ]),
          },
        ],
      });
      return;
    }
    if (name === "get_window_state") {
      reply({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              window_id: callArgs.window_id ?? "win-101",
              elements: [{ element_token: "el-save-btn", role: "button", name: "Save" }],
            }),
          },
        ],
      });
      return;
    }
    if (name === "screenshot") {
      reply({
        content: [
          { type: "text", text: "captured" },
          { type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
        ],
      });
      return;
    }
    reply({
      content: [{ type: "text", text: JSON.stringify({ ok: true, tool: name, args: callArgs }) }],
    });
    return;
  }

  process.stdout.write(
    `${JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "Method not found" } })}\n`,
  );
});
