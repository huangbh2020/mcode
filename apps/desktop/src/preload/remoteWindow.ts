/**
 * Minimal preload for independent remote-host desktop windows.
 *
 * Intentionally exposes NO local `window.api` / Node IPC bridge: a remote
 * window talks exclusively to the target Mcode host over HTTP/SSE using the
 * injected `window.mcodeRemote` config.
 */
import { contextBridge } from "electron";

interface RemoteWindowBootstrap {
  hostId: string;
  hostName: string;
  endpoint: string;
  token: string;
}

function readBootstrap(): RemoteWindowBootstrap | null {
  const prefix = "--mcode-remote=";
  const arg = process.argv.find((a) => a.startsWith(prefix));
  if (!arg) return null;
  try {
    const raw = Buffer.from(arg.slice(prefix.length), "base64url").toString("utf8");
    const parsed = JSON.parse(raw) as Partial<RemoteWindowBootstrap>;
    if (
      typeof parsed.hostId === "string" &&
      typeof parsed.hostName === "string" &&
      typeof parsed.endpoint === "string" &&
      typeof parsed.token === "string"
    ) {
      return parsed as RemoteWindowBootstrap;
    }
    return null;
  } catch {
    return null;
  }
}

const bootstrap = readBootstrap();
if (bootstrap) {
  contextBridge.exposeInMainWorld("mcodeRemote", bootstrap);
}
