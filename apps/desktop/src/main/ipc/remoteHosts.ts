/**
 * Remote hosts IPC handlers — manage saved remote Mcode computers and open
 * independent remote desktop windows from this machine.
 */
import type { IpcMain } from "electron";
import {
  IPC,
  RemoteHostDiscoverSchema,
  RemoteHostIdSchema,
  RemoteHostPairSchema,
  RemoteHostRenameSchema,
} from "@contracts/ipc";
import type {
  GatewayHostSummary,
  MobileHealthResult,
  PairingVerifyResult,
} from "@contracts/mobile";
import { relayManager } from "@main/relay/RelayManager.js";
import { pairingManager, detectHostLabel } from "@main/mobile/PairingManager.js";
import { remoteHostStore } from "@main/remote/remoteHostStore.js";
import {
  closeRemoteWindow,
  listOpenRemoteWindowIds,
  openRemoteWindow,
} from "@main/remote/remoteWindows.js";
import { log } from "@main/lib/logger.js";

function deriveGatewayBaseUrl(explicitBase?: string): string | null {
  const trimmed = explicitBase?.trim().replace(/\/+$/, "");
  if (trimmed && /^https?:\/\//i.test(trimmed)) return trimmed;
  const cfg = relayManager.getConfig();
  if (!cfg) return null;
  const pub = cfg.publicUrl?.trim().replace(/\/+$/, "");
  if (pub && /^https?:\/\//i.test(pub)) return pub;
  if (cfg.host?.trim()) return `http://${cfg.host.trim()}:${cfg.publicPort || 7331}`;
  return null;
}

async function fetchJsonWithTimeout<T>(url: string, init?: RequestInit, timeoutMs = 6000): Promise<{
  ok: boolean;
  status: number;
  data: T | null;
  error?: string;
}> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: ac.signal });
    const data = (await res.json().catch(() => null)) as T | null;
    if (!res.ok) {
      const errMsg =
        data && typeof data === "object" && "error" in (data as Record<string, unknown>)
          ? String((data as Record<string, unknown>).error)
          : `HTTP ${res.status}`;
      return { ok: false, status: res.status, data, error: errMsg };
    }
    return { ok: true, status: res.status, data };
  } catch (err) {
    return { ok: false, status: 0, data: null, error: (err as Error).message };
  } finally {
    clearTimeout(timer);
  }
}

export function registerRemoteHostsHandlers(ipcMain: IpcMain): void {
  ipcMain.handle(IPC.REMOTE_HOSTS_LIST, async () => {
    const openSet = new Set(listOpenRemoteWindowIds());
    const hosts = await remoteHostStore.list();
    return {
      hosts: hosts.map((h) => ({ ...h, windowOpen: openSet.has(h.hostId) })),
    };
  });

  ipcMain.handle(IPC.REMOTE_HOSTS_DISCOVER, async (_evt, raw) => {
    const input = RemoteHostDiscoverSchema.parse(raw ?? {});
    const baseUrl = deriveGatewayBaseUrl(input.baseUrl);
    if (!baseUrl) {
      return { ok: false, hosts: [] as GatewayHostSummary[], error: "未配置 VPS 地址" };
    }
    const res = await fetchJsonWithTimeout<{ ok?: boolean; hosts?: GatewayHostSummary[] }>(
      `${baseUrl}/hosts.json`,
    );
    if (!res.ok || !res.data?.ok || !Array.isArray(res.data.hosts)) {
      return {
        ok: false,
        baseUrl,
        hosts: [] as GatewayHostSummary[],
        error: res.error ?? "网关未返回主机列表（请确认目标 VPS 已升级到共享网关）",
      };
    }
    const selfId = pairingManager.getHostId();
    const filtered = res.data.hosts.filter((h) => h.hostId !== selfId);
    return { ok: true, baseUrl, hosts: filtered };
  });

  ipcMain.handle(IPC.REMOTE_HOSTS_PROBE, async (_evt, raw) => {
    const input = raw as { endpoint?: string };
    const clean = (input?.endpoint ?? "").trim().replace(/\/+$/, "");
    if (!clean || !/^https?:\/\//i.test(clean)) {
      return { ok: false, error: "请输入有效的 http(s):// 地址" };
    }
    const res = await fetchJsonWithTimeout<MobileHealthResult>(`${clean}/api/health`);
    if (!res.ok || !res.data?.ok) {
      return { ok: false, error: res.error ?? "无法连接目标电脑" };
    }
    return {
      ok: true,
      hostId: res.data.hostId,
      hostName: res.data.hostName,
      endpoint: clean,
    };
  });

  ipcMain.handle(IPC.REMOTE_HOSTS_PAIR, async (_evt, raw) => {
    const input = RemoteHostPairSchema.parse(raw);
    const cleanEndpoint = input.endpoint.trim().replace(/\/+$/, "");
    const deviceName = input.deviceName?.trim() || `${detectHostLabel()} (Desktop)`;

    const verifyRes = await fetchJsonWithTimeout<PairingVerifyResult>(
      `${cleanEndpoint}/api/pair/verify`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          nonce: input.nonce,
          code: input.code,
          deviceName,
        }),
      },
    );
    if (!verifyRes.ok || !verifyRes.data?.deviceToken) {
      return { ok: false, error: verifyRes.error ?? "配对失败" };
    }

    const hostId = verifyRes.data.hostId || `host-${Date.now().toString(36)}`;
    const now = Date.now();
    const host = await remoteHostStore.upsert({
      hostId,
      name: input.alias?.trim() || verifyRes.data.hostName || hostId,
      endpoint: cleanEndpoint,
      deviceToken: verifyRes.data.deviceToken,
      pairedAt: now,
      lastConnectedAt: now,
    });
    log.info(`remoteHosts: paired host ${hostId} (${host.name}) at ${cleanEndpoint}`);
    return { ok: true, host };
  });

  ipcMain.handle(IPC.REMOTE_HOSTS_RENAME, async (_evt, raw) => {
    const input = RemoteHostRenameSchema.parse(raw);
    await remoteHostStore.rename(input.hostId, input.name);
    return { ok: true as const };
  });

  ipcMain.handle(IPC.REMOTE_HOSTS_REMOVE, async (_evt, raw) => {
    const input = RemoteHostIdSchema.parse(raw);
    closeRemoteWindow(input.hostId);
    await remoteHostStore.remove(input.hostId);
    return { ok: true as const };
  });

  ipcMain.handle(IPC.REMOTE_HOSTS_OPEN_WINDOW, async (_evt, raw) => {
    const input = RemoteHostIdSchema.parse(raw);
    return openRemoteWindow(input.hostId);
  });

  ipcMain.handle(IPC.REMOTE_HOSTS_LIST_OPEN, async () => {
    return { hostIds: listOpenRemoteWindowIds() };
  });

  log.info("remoteHosts: IPC handlers registered");
}
