/**
 * MobileConnectDialog — PC-side "connect phone" dialog.
 *
 * Owns the full pairing UX: when opened it asks main for a fresh pairing
 * (QR URL + 6-digit code), renders the QR via `qrcode`, polls the connected-
 * device list, and lets the user revoke a device. The dialog is self-contained
 * and exposes a trigger button the Titlebar renders.
 *
 * Pairing lifecycle:
 *   open → mobile.startPairing() → show QR + code (5-min countdown)
 *   phone scans + enters code → main verifies → device appears in list
 *   close → stop polling (the pending pairing stays alive on the server for
 *   its full TTL — cancelling on close broke the common test flow where the
 *   user reads the code, then switches to the phone to type it).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import QRCode from "qrcode";
import { Dialog } from "@renderer/components/ui/index.js";
import { cn } from "@renderer/lib/cn.js";
import {
  IconCopy,
  IconDeviceDesktop,
  IconDeviceMobile,
  IconDevices,
  IconRefresh,
  IconTrash,
  IconWifi,
  IconWorld,
} from "@renderer/lib/icons.js";
import { api, isRemoteWindow } from "@renderer/lib/api.js";
import { copyText } from "@renderer/lib/clipboard.js";
import { RemoteConnectPanel } from "@renderer/components/mobile/RemoteConnectPanel.js";
import { RemoteHostsPanel } from "./RemoteHostsDialog.js";
import type { PairingStartResult, PairedDevice } from "@contracts/mobile";
import type { RelayStatus } from "@contracts/ipc";
import { useI18n } from "@renderer/lib/i18n/index.js";

/** Self-contained trigger button + unified dialog rendered in the left
 *  sidebar's bottom settings rail. Integrates phone LAN pairing, VPS remote
 *  access, and remote desktop computers in a single tabbed dialog. Signals
 *  on the icon itself: combined active phone devices + open remote windows
 *  as a corner badge, and accent tint while relay is connected or any remote
 *  window is open. */
export function MobileConnectButton() {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  // Live relay status, so the button can show an "enabled" indicator when
  // remote access is active (connected) even outside the dialog.
  const [relayConnected, setRelayConnected] = useState(false);
  // Number of paired devices that made a request recently (activity window).
  // Polled periodically — the server's `lastSeenAt` only refreshes on request,
  // so a push event alone wouldn't keep the count fresh.
  const [activeCount, setActiveCount] = useState(0);
  const [remoteOpenCount, setRemoteOpenCount] = useState(0);

  const refreshRemoteOpenCount = useCallback(async () => {
    try {
      const { hostIds } = await api.remoteHosts.listOpen();
      setRemoteOpenCount(hostIds.length);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    if (isRemoteWindow) return;
    let cancelled = false;
    // Seed with current status, then keep in sync via pushed relay:event.
    void api.relay.status().then((s) => {
      if (!cancelled) setRelayConnected(s.state === "connected");
    });
    const unsub = api.on.relayEvent((msg: { status: RelayStatus }) => {
      if (!cancelled) setRelayConnected(msg.status.state === "connected");
    });
    return () => {
      cancelled = true;
      unsub();
    };
  }, []);

  // Poll the active phone device count so the button reflects live activity
  // even without any relay events (a paired-but-idle phone slowly ages out of
  // the window).
  useEffect(() => {
    if (isRemoteWindow) return;
    let cancelled = false;
    const tick = async () => {
      try {
        const { count } = await api.mobile.getActiveCount();
        if (!cancelled) setActiveCount(count);
      } catch {
        // ignore — server may be down
      }
    };
    void tick();
    const interval = setInterval(tick, 15_000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, []);

  useEffect(() => {
    if (isRemoteWindow) return;
    void refreshRemoteOpenCount();
    const timer = setInterval(() => void refreshRemoteOpenCount(), 5000);
    return () => clearInterval(timer);
  }, [refreshRemoteOpenCount]);

  if (isRemoteWindow) return null;

  const badgeCount = activeCount + remoteOpenCount;
  const isActive = relayConnected || remoteOpenCount > 0;
  const titleParts = [t("layout.connectDevices")];
  if (relayConnected) titleParts.push(t("layout.relayConnected"));
  if (activeCount > 0) titleParts.push(t("layout.activeDevices", { n: activeCount }));
  if (remoteOpenCount > 0) titleParts.push(t("layout.remoteHosts.openCount", { n: remoteOpenCount }));

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={cn(
          "relative flex h-7 w-7 shrink-0 items-center justify-center rounded transition-colors [font-size:var(--right-panel-font-size)]",
          "text-content-muted hover:bg-surface-hover hover:text-content",
          open && "bg-surface-hover text-content",
        )}
        title={titleParts.join(" · ")}
      >
        <IconDevices size={14} className={cn("shrink-0", isActive && "text-accent")} />
        {badgeCount > 0 && (
          <span
            className="absolute -right-0.5 -top-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-accent px-1 text-[9px] font-bold leading-none text-white"
          >
            {badgeCount}
          </span>
        )}
      </button>
      <Dialog.Root open={open} onOpenChange={setOpen}>
        <Dialog.Portal>
          <Dialog.Backdrop />
          <Dialog.Popup className="flex max-h-[86vh] w-[min(600px,94vw)] flex-col overflow-hidden p-0">
            <MobileConnectPanel open={open} onRemoteHostsChanged={() => void refreshRemoteOpenCount()} />
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}

function MobileConnectPanel({
  open,
  onRemoteHostsChanged,
}: {
  open: boolean;
  onRemoteHostsChanged: () => void;
}) {
  const { t } = useI18n();
  const [tab, setTab] = useState<"lan" | "remote" | "hosts">("lan");
  const [pairing, setPairing] = useState<PairingStartResult | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [devices, setDevices] = useState<PairedDevice[]>([]);
  const [status, setStatus] = useState<{
    running: boolean;
    endpoint: string;
    lanIp: string | null;
    lanIps: string[];
    hostId: string;
    hostName: string;
  } | null>(null);
  const [hostNameDraft, setHostNameDraft] = useState("");
  const [hostNameSaved, setHostNameSaved] = useState(false);
  const hostNameInitRef = useRef(false);
  const [now, setNow] = useState(Date.now());
  const [copied, setCopied] = useState(false);
  const pollTimer = useRef<ReturnType<typeof setInterval> | null>(null);

  const beginPairing = useCallback(async (host?: string, force = false) => {
    try {
      const res = await api.mobile.startPairing(
        host !== undefined || force ? { host, force } : undefined,
      );
      setPairing(res.pairing);
      const dataUrl = await QRCode.toDataURL(res.pairing.qrUrl, {
        margin: 1,
        width: 220,
        color: { dark: "#0b0b0c", light: "#ffffff" },
      });
      setQrDataUrl(dataUrl);
    } catch (err) {
      console.error("startPairing failed", err);
    }
  }, []);

  /** Regenerate the pairing using a specific LAN IP (when the phone can't reach
   *  the auto-detected one). */
  const rebindEndpoint = useCallback(
    (ip: string) => {
      void beginPairing(ip);
    },
    [beginPairing],
  );

  /** Copy the pairing link (QR content) to the clipboard — the PC-testing path
   *  that doesn't need a phone to decode the QR. Uses the shared copyText
   *  helper (execCommand fallback) so the copy still lands when the clipboard
   *  API is unavailable/denied; the "已复制" feedback only shows on success. */
  const copyPairingLink = useCallback(async () => {
    if (!pairing) return;
    const ok = await copyText(pairing.qrUrl);
    if (ok) setCopied(true);
    else console.error("copy pairing link failed");
  }, [pairing]);

  // Auto-reset the "已复制" feedback after 2s.
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(t);
  }, [copied]);

  const refreshDevices = useCallback(async () => {
    try {
      const [d, s] = await Promise.all([api.mobile.listDevices(), api.mobile.getStatus()]);
      setDevices(d.devices);
      setStatus({
        running: s.running,
        endpoint: s.endpoint,
        lanIp: s.lanIp,
        lanIps: s.lanIps,
        hostId: s.hostId,
        hostName: s.hostName,
      });
      if (!hostNameInitRef.current && s.hostName) {
        hostNameInitRef.current = true;
        setHostNameDraft(s.hostName);
      }
    } catch {
      // ignore — non-fatal
    }
  }, []);

  // On open: start a pairing + load devices/status. The pending pairing stays
  // alive on the server for its full TTL (5 min) even after the dialog closes
  // (see header). Closing just stops polling + clears local UI state.
  useEffect(() => {
    if (!open) {
      setPairing(null);
      setQrDataUrl(null);
      if (pollTimer.current) clearInterval(pollTimer.current);
      return;
    }
    void beginPairing();
    void refreshDevices();
    // Poll device list every 3s while open (so a freshly-paired phone appears).
    pollTimer.current = setInterval(() => {
      void refreshDevices();
    }, 3000);
    return () => {
      if (pollTimer.current) clearInterval(pollTimer.current);
    };
  }, [open, beginPairing, refreshDevices]);

  // 1s ticker for the countdown + auto-refresh pairing when expired.
  useEffect(() => {
    if (!open) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [open]);

  const expired = pairing ? now > pairing.expiresAt : false;
  useEffect(() => {
    if (open && pairing && expired) {
      // Auto-renew once expired so the user doesn't have to click.
      void beginPairing();
    }
  }, [open, pairing, expired, beginPairing]);

  const remainingSec = useMemo(() => {
    if (!pairing) return 0;
    return Math.max(0, Math.ceil((pairing.expiresAt - now) / 1000));
  }, [pairing, now]);

  const handleRevoke = useCallback(
    async (deviceId: string) => {
      try {
        await api.mobile.revokeDevice({ deviceId });
        await refreshDevices();
      } catch (err) {
        console.error("revoke failed", err);
      }
    },
    [refreshDevices],
  );

  const saveHostName = useCallback(async () => {
    try {
      const updated = await api.mobile.setHostName({ hostName: hostNameDraft });
      setHostNameDraft(updated.hostName);
      setStatus((prev) => (prev ? { ...prev, hostId: updated.hostId, hostName: updated.hostName } : prev));
      setHostNameSaved(true);
    } catch (err) {
      console.error("setHostName failed", err);
    }
  }, [hostNameDraft]);

  useEffect(() => {
    if (!hostNameSaved) return;
    const timer = setTimeout(() => setHostNameSaved(false), 1800);
    return () => clearTimeout(timer);
  }, [hostNameSaved]);

  const serverDown = status && !status.running;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Pinned header: title, subtitle, and mode tabs + inline host name */}
      <div className="shrink-0 border-b border-edge px-5 pt-4">
        <Dialog.Title className="pr-8">{t("layout.connectDevices")}</Dialog.Title>
        <Dialog.Description className="mt-0.5">{t("layout.connectDevicesDesc")}</Dialog.Description>
        <Dialog.Close />

        <div className="mt-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
          <div className="flex gap-1">
            <button
              type="button"
              onClick={() => setTab("lan")}
              className={cn(
                "flex items-center gap-1.5 border-b-2 px-2.5 py-2 text-xs font-medium transition-colors",
                tab === "lan"
                  ? "border-accent text-accent"
                  : "border-transparent text-content-muted hover:text-content",
              )}
            >
              <IconWifi size={14} />
              {t("layout.pairLan")}
            </button>
            <button
              type="button"
              onClick={() => setTab("remote")}
              className={cn(
                "flex items-center gap-1.5 border-b-2 px-2.5 py-2 text-xs font-medium transition-colors",
                tab === "remote"
                  ? "border-accent text-accent"
                  : "border-transparent text-content-muted hover:text-content",
              )}
            >
              <IconWorld size={14} />
              {t("layout.remoteAccess")}
            </button>
            <button
              type="button"
              onClick={() => setTab("hosts")}
              className={cn(
                "flex items-center gap-1.5 border-b-2 px-2.5 py-2 text-xs font-medium transition-colors",
                tab === "hosts"
                  ? "border-accent text-accent"
                  : "border-transparent text-content-muted hover:text-content",
              )}
            >
              <IconDeviceDesktop size={14} />
              {t("layout.remoteHosts.title")}
            </button>
          </div>

          {/* Inline host identity editor (used on VPS multi-host selector & remote windows) */}
          <div className="mb-1 flex min-w-0 max-w-[230px] flex-1 items-center gap-1.5 rounded-md border border-edge bg-surface-muted/50 px-2 py-1">
            <span className="shrink-0 text-[10.5px] text-content-subtle">
              {t("layout.hostNameLabel")}
            </span>
            <input
              value={hostNameDraft}
              onChange={(e) => setHostNameDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void saveHostName();
              }}
              placeholder={t("layout.hostNamePlaceholder")}
              maxLength={48}
              className="min-w-0 flex-1 bg-transparent text-[11px] font-medium text-content outline-none placeholder:text-content-subtle"
            />
            <button
              type="button"
              onClick={() => void saveHostName()}
              className="shrink-0 rounded px-1 py-0.5 text-[10.5px] font-medium text-accent hover:bg-surface-hover"
            >
              {hostNameSaved ? t("layout.hostNameSaved") : t("layout.hostNameSave")}
            </button>
          </div>
        </div>
      </div>

      {/* Scrollable body */}
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        {tab === "hosts" ? (
          <RemoteHostsPanel
            open={open}
            onChanged={onRemoteHostsChanged}
            onOpenRemoteAccess={() => setTab("remote")}
          />
        ) : (
          <>
            {tab === "remote" ? (
              <RemoteConnectPanel />
            ) : (
              <>
                {serverDown && (
                  <div className="mb-3 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning">
                    {t("layout.mobileServerDown")}
                  </div>
                )}

                <div className="flex gap-5">
                  <div className="flex shrink-0 flex-col items-center gap-2">
                    <div className="rounded-xl border border-edge bg-white p-2 shadow-sm">
                      {qrDataUrl ? (
                        <img src={qrDataUrl} alt={t("layout.pairingQr")} className="h-[168px] w-[168px]" />
                      ) : (
                        <div className="flex h-[168px] w-[168px] items-center justify-center text-xs text-content-subtle">
                          {t("layout.generating")}
                        </div>
                      )}
                    </div>
                    <div className="flex items-center gap-3">
                      <button
                        type="button"
                        onClick={() => void beginPairing(undefined, true)}
                        className="flex items-center gap-1 text-xs text-content-muted hover:text-content"
                      >
                        <IconRefresh size={12} /> {t("layout.refreshQr")}
                      </button>
                      <button
                        type="button"
                        onClick={() => void copyPairingLink()}
                        disabled={!pairing}
                        className="flex items-center gap-1 text-xs text-content-muted hover:text-content disabled:opacity-40"
                        title={t("layout.copyPairingLinkTitle")}
                      >
                        <IconCopy size={12} /> {copied ? t("common.copied") : t("layout.copyLink")}
                      </button>
                    </div>
                  </div>

                  <div className="flex min-w-0 flex-1 flex-col justify-center">
                    <div className="text-xs text-content-muted">{t("layout.verifyCode")}</div>
                    <div className="mt-1 font-mono text-3xl font-bold tracking-[0.28em] text-content">
                      {pairing ? pairing.code : "------"}
                    </div>
                    <div className="mt-1 text-[11px] text-content-subtle">
                      {pairing
                        ? expired
                          ? t("layout.pairingExpired")
                          : t("layout.pairingExpiresIn", {
                              time: `${Math.floor(remainingSec / 60)}:${String(remainingSec % 60).padStart(2, "0")}`,
                            })
                        : ""}
                    </div>
                    {status?.endpoint && (
                      <div className="mt-3 text-[11px] text-content-subtle">
                        {t("layout.lanAddress")}
                        <span className="font-mono text-content">{status.endpoint}</span>
                      </div>
                    )}
                    {status && status.lanIps.length > 1 && (
                      <div className="mt-1.5 flex flex-wrap gap-1">
                        {status.lanIps
                          .filter((ip) => status.endpoint.indexOf(ip) < 0)
                          .map((ip) => (
                            <button
                              key={ip}
                              type="button"
                              onClick={() => void rebindEndpoint(ip)}
                              className="rounded border border-edge px-1.5 py-0.5 font-mono text-[10px] text-content-subtle hover:bg-surface-hover hover:text-content"
                              title={t("layout.regenerateWithIp", { ip })}
                            >
                              {ip}
                            </button>
                          ))}
                      </div>
                    )}
                    <div className="mt-2 text-[11px] leading-relaxed text-content-subtle">
                      {t("layout.lanHint")}
                    </div>
                  </div>
                </div>
              </>
            )}

            {/* Compact paired devices section with inline refresh */}
            <div className="mt-4 border-t border-edge pt-3.5">
              <div className="mb-2 flex items-center justify-between">
                <span className="text-xs font-medium text-content-muted">
                  {t("layout.connectedDevices", { n: devices.length })}
                </span>
                <button
                  type="button"
                  onClick={() => void refreshDevices()}
                  className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-content-muted hover:bg-surface-hover hover:text-content"
                >
                  <IconRefresh size={11} />
                  {t("layout.refreshDevices")}
                </button>
              </div>
              {devices.length === 0 ? (
                <div className="rounded-lg border border-dashed border-edge px-3 py-2.5 text-center text-xs text-content-subtle">
                  {t("layout.noDevices")}
                </div>
              ) : (
                <ul className="space-y-1.5">
                  {devices.map((d) => (
                    <li
                      key={d.deviceId}
                      className="flex items-center gap-2 rounded-lg border border-edge bg-surface-muted/60 px-3 py-1.5"
                    >
                      <IconDeviceMobile size={15} className="shrink-0 text-content-muted" />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-xs font-medium text-content">{d.name}</div>
                        <div className="text-[10.5px] text-content-subtle">
                          {t("layout.pairedAt", { time: new Date(d.pairedAt).toLocaleString() })}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleRevoke(d.deviceId)}
                        className="rounded p-1 text-content-subtle hover:bg-surface-hover hover:text-danger"
                        title={t("layout.revokeDevice")}
                      >
                        <IconTrash size={14} />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
