/**
 * End-to-end headless smoke test for `mcode-desktop`:
 *   CuaDriverClient ↔ fake-cua-driver.mjs ↔ DesktopMcpHost (HTTP) ↔ policy/gate
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CuaDriverClient, probeCuaDriverExecutable } from "../../apps/desktop/src/main/desktop/cuaDriverClient.js";
import { DesktopMcpHost } from "../../apps/desktop/src/main/desktop/desktopMcpHost.js";
import { classifyDesktopTool, normalizeDesktopAppName } from "../../apps/desktop/src/main/desktop/desktopToolPolicy.js";
import type { ApprovalRequest, ProviderApprovalDecision } from "../../packages/contracts/src/provider.js";
import type { DesktopEvent } from "../../packages/contracts/src/ipc.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAKE_DRIVER = path.resolve(__dirname, "fake-cua-driver.mjs");

let passed = 0;
function check(label: string, cond: unknown): void {
  assert.ok(cond, `FAIL: ${label}`);
  passed++;
}

async function postRpc(url: string, body: unknown, headers?: Record<string, string>) {
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

async function main() {
  // 1. Pre-activation Smoke Gate (--version + live MCP initialize + tools/list)
  const probe = await probeCuaDriverExecutable(process.execPath, [FAKE_DRIVER, "mcp"]);
  check("smoke gate succeeds against fake driver", probe.ok === true);
  check("smoke gate discovers all 7 tools", probe.toolCount === 7);

  // 2. Policy classification unit checks (Fail-Closed + High-Risk)
  check("list_windows is read", classifyDesktopTool("list_windows", {}) === "read");
  check("click is write", classifyDesktopTool("click", {}) === "write");
  check("future_unknown_tool is fail-closed write", classifyDesktopTool("future_unknown_tool", {}) === "write");
  check("kill_app is high_risk", classifyDesktopTool("kill_app", {}) === "high_risk");
  check("Alt+F4 hotkey is high_risk", classifyDesktopTool("hotkey", { keys: ["Alt", "F4"] }) === "high_risk");
  check("Ctrl+C hotkey is standard write", classifyDesktopTool("hotkey", { keys: ["Ctrl", "C"] }) === "write");
  check("normalizeDesktopAppName strips .exe", normalizeDesktopAppName("Notepad.EXE") === "notepad");

  // 3. Spin up real DesktopMcpHost backed by CuaDriverClient → fake-cua-driver.mjs
  const client = new CuaDriverClient({
    exePath: process.execPath,
    args: [FAKE_DRIVER, "mcp"],
  });

  const trustedApps = new Set<string>();
  const approvalLog: Array<{ tool: string; desktopApp?: string }> = [];
  const screenshotLog: Array<{ sessionId: string; toolName: string; len: number }> = [];
  const events: DesktopEvent[] = [];

  const host = new DesktopMcpHost({
    client,
    selfPid: 99999,
    gateAction: async ({ toolName, risk, target, mode, requestApproval }) => {
      if (risk === "read" && mode !== "plan") return { allow: true };
      const displayApp = target.appName;
      const allowAppGrant = risk === "write" && Boolean(displayApp) && mode !== "plan";
      if (allowAppGrant && displayApp && trustedApps.has(normalizeDesktopAppName(displayApp))) {
        return { allow: true };
      }
      const req: ApprovalRequest = {
        requestId: `req-${approvalLog.length + 1}`,
        toolName: `mcode-desktop:${toolName}`,
        input: {},
        ...(allowAppGrant && displayApp ? { desktopApp: displayApp } : {}),
      };
      const decision: ProviderApprovalDecision = requestApproval
        ? await requestApproval(req)
        : { allow: false, reason: "no bridge" };
      if (decision.allow && decision.persist && req.desktopApp) {
        trustedApps.add(normalizeDesktopAppName(req.desktopApp));
      }
      return { allow: decision.allow, reason: decision.reason };
    },
    onScreenshot: (info) => {
      screenshotLog.push({ sessionId: info.sessionId, toolName: info.toolName, len: info.data.length });
    },
    onEvent: (ev) => events.push(ev),
  });

  try {
    const sessionUrl = await host.getSessionUrl("sess-1");
    const providerUrl = await host.getProviderUrl("codex-sdk");
    const badTokenUrl = sessionUrl.replace(/\/[0-9a-f]{48}\//, "/000000000000000000000000000000000000000000000000/");

    host.registerSession({
      sessionId: "sess-1",
      providerId: "codex-sdk",
      cwd: process.cwd(),
      getPermissionMode: () => "default",
      getTurnNumber: () => 1,
      requestApproval: async (req) => {
        approvalLog.push({ tool: req.toolName, desktopApp: req.desktopApp });
        // Grant with persist on first Notepad write; deny kill_app
        if (req.toolName.endsWith(":kill_app")) return { allow: false, reason: "user denied kill" };
        return { allow: true, persist: Boolean(req.desktopApp) };
      },
    });

    // 4. HTTP transport security checks
    const badTokRes = await postRpc(badTokenUrl, { jsonrpc: "2.0", id: 1, method: "ping" });
    check("wrong token rejected with 404", badTokRes.status === 404);

    const getRes = await fetch(sessionUrl, { method: "GET" });
    check("GET returns 405", getRes.status === 405);

    const delRes = await fetch(sessionUrl, { method: "DELETE" });
    check("DELETE returns 204", delRes.status === 204);

    const notifRes = await postRpc(sessionUrl, { jsonrpc: "2.0", method: "notifications/initialized" });
    check("notification returns 202", notifRes.status === 202);

    // 5. MCP initialize + tools/list passthrough
    const initJson = (await (await postRpc(sessionUrl, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })).json()) as any;
    check("initialize returns mcode-desktop serverInfo", initJson.result?.serverInfo?.name === "mcode-desktop");

    const listJson = (await (await postRpc(sessionUrl, { jsonrpc: "2.0", id: 2, method: "tools/list" })).json()) as any;
    check("tools/list passes through 7 tools", listJson.result?.tools?.length === 7);

    // 6. Read-only calls pass with 0 prompts & populate window_id/token -> app index
    const winRes = (await (await postRpc(sessionUrl, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_windows", arguments: {} } })).json()) as any;
    check("list_windows succeeds without approval", !winRes.result?.isError && approvalLog.length === 0);

    const stateRes = (await (await postRpc(sessionUrl, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "get_window_state", arguments: { window_id: "win-101" } } })).json()) as any;
    check("get_window_state succeeds without approval", !stateRes.result?.isError && approvalLog.length === 0);

    // 7. Write using ONLY element_token resolves Notepad via index → prompts once with desktopApp="Notepad"
    const click1 = (await (await postRpc(sessionUrl, { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "click", arguments: { element_token: "el-save-btn" } } })).json()) as any;
    check("first click succeeds after app approval", !click1.result?.isError);
    check("approval carried resolved desktopApp=Notepad", approvalLog.length === 1 && approvalLog[0].desktopApp === "Notepad");

    // 8. Second click on Notepad hits App allowlist → 0 additional prompts!
    const click2 = (await (await postRpc(providerUrl, { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "click", arguments: { window_id: "win-101" } } })).json()) as any;
    check("second click via provider route auto-approved by Notepad allowlist", !click2.result?.isError && approvalLog.length === 1);

    // 9. High-risk actions ignore App allowlist (even for trusted Notepad!) & omit desktopApp
    const altF4 = (await (await postRpc(sessionUrl, { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "hotkey", arguments: { keys: ["Alt", "F4"], app: "Notepad" } } })).json()) as any;
    check("Alt+F4 forced prompt despite trusted Notepad", !altF4.result?.isError && approvalLog.length === 2 && approvalLog[1].desktopApp === undefined);

    const killRes = (await (await postRpc(sessionUrl, { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "kill_app", arguments: { app: "Notepad" } } })).json()) as any;
    check("kill_app denied when user rejects", killRes.result?.isError === true && approvalLog.length === 3 && approvalLog[2].desktopApp === undefined);

    // 10. Hard red-line: self-targeting Mcode window/PID blocked WITHOUT prompting!
    const selfRes = (await (await postRpc(sessionUrl, { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "click", arguments: { window_id: "win-self" } } })).json()) as any;
    check("self-target click blocked without approval prompt", selfRes.result?.isError === true && approvalLog.length === 3);
    check("self-target error mentions security policy", String(selfRes.result?.content?.[0]?.text ?? "").includes("security policy"));

    // 11. Unknown upstream tool (Fail-Closed) prompts on untrusted app
    const unkRes = (await (await postRpc(sessionUrl, { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "future_unknown_tool", arguments: { app: "Excel" } } })).json()) as any;
    check("unknown future tool triggers approval (fail-closed)", !unkRes.result?.isError && approvalLog.length === 4 && approvalLog[3].desktopApp === "Excel");

    // 12. Screenshot triggers onScreenshot hook
    const shotRes = (await (await postRpc(sessionUrl, { jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "screenshot", arguments: { window_id: "win-101" } } })).json()) as any;
    check("screenshot returns image block and triggers hook", !shotRes.result?.isError && screenshotLog.length === 1 && screenshotLog[0].sessionId === "sess-1");

    // 13. Emergency Stop blocks mutations immediately and resumes cleanly
    await host.triggerEmergencyStop();
    check("emergencyStop flag set", host.isEmergencyStopped() === true);
    const stoppedClick = (await (await postRpc(sessionUrl, { jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "click", arguments: { app: "Notepad" } } })).json()) as any;
    check("click blocked during emergency stop", stoppedClick.result?.isError === true && String(stoppedClick.result?.content?.[0]?.text ?? "").includes("Emergency Stop"));

    host.resumeFromEmergencyStop();
    check("emergencyStop cleared on resume", host.isEmergencyStopped() === false);
    const resumedClick = (await (await postRpc(sessionUrl, { jsonrpc: "2.0", id: 13, method: "tools/call", params: { name: "click", arguments: { app: "Notepad" } } })).json()) as any;
    check("click works again after resume (client auto-restarts)", !resumedClick.result?.isError);
    check("activity events emitted", events.some((e) => e.type === "activity" && e.active === true));

    console.log(`desktop-mcp-smoke: ALL ${passed} assertions passed!`);
  } finally {
    await host.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
