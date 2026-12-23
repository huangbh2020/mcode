/**
 * remoteWindows — manages independent Electron BrowserWindows connected to
 * remote Mcode desktops (over VPS shared gateway or LAN).
 *
 * Each remote window runs in complete isolation from the local main window:
 *  - Its own `session.fromPartition("remote-<hostId>")` so cookies/storage and
 *    CSP never collide with the local window (the local prod CSP locks
 *    `connect-src` to `'self'`, which would block HTTP/SSE to a remote VPS).
 *  - Its own minimal preload (`remoteWindow.mjs`) exposing ONLY
 *    `window.mcodeRemote` — NO local `window.api`, so a remote window can never
 *    accidentally touch this PC's filesystem, DB, or Claude CLI.
 *  - Separate lifecycle from `mainWindow` (closing it never triggers the local
 *    quit probe or stops tasks on the remote PC).
 */
import { BrowserWindow, session } from "electron";
import { join } from "node:path";
import { is } from "@main/utils.js";
import { log } from "@main/lib/logger.js";
import { remoteHostStore } from "./remoteHostStore.js";
import type { StoredRemoteHost } from "@contracts/mobile";

const remoteWindows = new Map<string, BrowserWindow>();
const cspConfiguredPartitions = new Set<string>();

function ensureRemotePartitionCsp(partitionName: string): Electron.Session {
  const ses = session.fromPartition(partitionName);
  if (is.prod && !cspConfiguredPartitions.has(partitionName)) {
    cspConfiguredPartitions.add(partitionName);
    ses.webRequest.onHeadersReceived((details, callback) => {
      callback({
        responseHeaders: {
          ...details.responseHeaders,
          "Content-Security-Policy": [
            "default-src 'self' http: https:; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' http: https: data: blob:; media-src 'self' http: https: data: blob:; connect-src 'self' http: https: ws: wss:; font-src 'self' data:",
          ],
        },
      });
    });
  }
  return ses;
}

function encodeRemoteArg(host: StoredRemoteHost): string {
  const payload = {
    hostId: host.hostId,
    hostName: host.name,
    endpoint: host.endpoint,
    token: host.deviceToken,
  };
  return `--mcode-remote=${Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")}`;
}

export function listOpenRemoteWindowIds(): string[] {
  const alive: string[] = [];
  for (const [id, win] of remoteWindows.entries()) {
    if (win.isDestroyed()) {
      remoteWindows.delete(id);
    } else {
      alive.push(id);
    }
  }
  return alive;
}

export async function openRemoteWindow(hostId: string): Promise<{ ok: boolean; error?: string }> {
  const existing = remoteWindows.get(hostId);
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore();
    existing.focus();
    void remoteHostStore.touch(hostId);
    return { ok: true };
  }

  const host = await remoteHostStore.getStored(hostId);
  if (!host) {
    return { ok: false, error: "未找到该远程电脑的配置" };
  }

  const safeId = host.hostId.replace(/[^a-zA-Z0-9_-]/g, "") || "default";
  const partitionName = `remote-${safeId}`;
  const ses = ensureRemotePartitionCsp(partitionName);

  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    title: `Mcode · ${host.name} (Remote)`,
    backgroundColor: "#1a1d24",
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, "../preload/remoteWindow.mjs"),
      session: ses,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      additionalArguments: [encodeRemoteArg(host)],
    },
  });

  remoteWindows.set(hostId, win);
  void remoteHostStore.touch(hostId);

  win.on("page-title-updated", (e) => {
    e.preventDefault();
    win.setTitle(`Mcode · ${host.name} (Remote)`);
  });

  win.on("closed", () => {
    if (remoteWindows.get(hostId) === win) {
      remoteWindows.delete(hostId);
    }
    log.info(`remote window closed: ${hostId}`);
  });

  win.webContents.on("did-fail-load", (_e, code, desc, url) => {
    log.error(`[remote:${hostId}:FAIL_LOAD] ${code} ${desc} ${url}`);
  });

  if (is.dev && process.env["ELECTRON_RENDERER_URL"]) {
    await win.loadURL(process.env["ELECTRON_RENDERER_URL"]);
  } else {
    await win.loadFile(join(__dirname, "../renderer/index.html"));
  }

  log.info(`remote window opened: ${hostId} (${host.endpoint})`);
  return { ok: true };
}

export function closeRemoteWindow(hostId: string): void {
  const win = remoteWindows.get(hostId);
  if (win && !win.isDestroyed()) {
    win.close();
  }
  remoteWindows.delete(hostId);
}

export function closeAllRemoteWindows(): void {
  for (const [id, win] of [...remoteWindows.entries()]) {
    try {
      if (!win.isDestroyed()) win.destroy();
    } catch {
      // best-effort on quit
    }
    remoteWindows.delete(id);
  }
}
