/**
 * RemoteHostsDialog — desktop trigger + dialog for connecting to another Mcode
 * computer (via the shared VPS gateway or LAN) in an independent Electron window.
 */
import { useCallback, useEffect, useState } from "react";
import { Dialog, Button } from "@renderer/components/ui/index.js";
import { cn } from "@renderer/lib/cn.js";
import {
  IconDeviceDesktop,
  IconExternalLink,
  IconLoader2,
  IconRefresh,
  IconServer,
  IconTrash,
  IconAlertCircle,
  IconCheck,
} from "@renderer/lib/icons.js";
import { api, isRemoteWindow } from "@renderer/lib/api.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import type { GatewayHostSummary, RemoteHost } from "@contracts/mobile";

type SavedHostRow = RemoteHost & { windowOpen: boolean };

/** Self-contained button + dialog placed next to MobileConnectButton in the
 *  sidebar footer. Hidden inside remote windows (remote windows only talk to
 *  their own target host). */
export function RemoteHostsButton() {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [openCount, setOpenCount] = useState(0);

  const refreshOpenCount = useCallback(async () => {
    try {
      const { hostIds } = await api.remoteHosts.listOpen();
      setOpenCount(hostIds.length);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    if (isRemoteWindow) return;
    void refreshOpenCount();
    const timer = setInterval(() => void refreshOpenCount(), 5000);
    return () => clearInterval(timer);
  }, [refreshOpenCount]);

  if (isRemoteWindow) return null;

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
        title={
          openCount > 0
            ? `${t("layout.remoteHosts.button")} · ${t("layout.remoteHosts.openCount", { n: openCount })}`
            : t("layout.remoteHosts.button")
        }
      >
        <IconDeviceDesktop size={14} className={cn("shrink-0", openCount > 0 && "text-accent")} />
        {openCount > 0 && (
          <span
            className="absolute -right-0.5 -top-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-accent px-1 text-[9px] font-bold leading-none text-white"
          >
            {openCount}
          </span>
        )}
      </button>
      <Dialog.Root open={open} onOpenChange={setOpen}>
        <Dialog.Portal>
          <Dialog.Backdrop />
          <Dialog.Popup className="w-[min(460px,94vw)] max-h-[85vh] overflow-y-auto p-5">
            <RemoteHostsPanel open={open} onChanged={() => void refreshOpenCount()} />
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}

function parsePairingLink(raw: string): { endpoint: string; nonce: string } | null {
  try {
    const u = new URL(raw.trim());
    const nonce = u.searchParams.get("nonce")?.trim();
    if (!nonce) return null;
    const cleanPath = u.pathname.replace(/\/+$/, "");
    return {
      endpoint: `${u.origin}${cleanPath}`,
      nonce,
    };
  } catch {
    return null;
  }
}

function RemoteHostsPanel({ open, onChanged }: { open: boolean; onChanged: () => void }) {
  const { t } = useI18n();
  const [saved, setSaved] = useState<SavedHostRow[]>([]);
  const [discovered, setDiscovered] = useState<GatewayHostSummary[]>([]);
  const [discoverBase, setDiscoverBase] = useState<string | null>(null);
  const [discoverError, setDiscoverError] = useState<string | null>(null);
  const [discovering, setDiscovering] = useState(false);

  const [pairLink, setPairLink] = useState("");
  const [pairCode, setPairCode] = useState("");
  const [pairAlias, setPairAlias] = useState("");
  const [pairing, setPairing] = useState(false);
  const [pairError, setPairError] = useState<string | null>(null);
  const [pairSuccess, setPairSuccess] = useState(false);

  const loadSaved = useCallback(async () => {
    try {
      const { hosts } = await api.remoteHosts.list();
      setSaved(hosts);
      onChanged();
    } catch {
      // ignore
    }
  }, [onChanged]);

  const discover = useCallback(async () => {
    setDiscovering(true);
    setDiscoverError(null);
    try {
      const res = await api.remoteHosts.discover();
      if (res.ok) {
        setDiscovered(res.hosts);
        setDiscoverBase(res.baseUrl ?? null);
      } else {
        setDiscovered([]);
        setDiscoverError(res.error ?? t("layout.remoteHosts.discoverNeedVps"));
      }
    } catch (err) {
      setDiscoverError((err as Error).message);
    } finally {
      setDiscovering(false);
    }
  }, [t]);

  useEffect(() => {
    if (!open) return;
    void loadSaved();
    void discover();
  }, [open, loadSaved, discover]);

  useEffect(() => {
    if (!pairSuccess) return;
    const timer = setTimeout(() => setPairSuccess(false), 2500);
    return () => clearTimeout(timer);
  }, [pairSuccess]);

  const handleOpen = useCallback(
    async (hostId: string) => {
      const res = await api.remoteHosts.openWindow({ hostId });
      if (!res.ok && res.error) {
        setPairError(res.error);
      }
      await loadSaved();
    },
    [loadSaved],
  );

  const handleRemove = useCallback(
    async (hostId: string) => {
      await api.remoteHosts.remove({ hostId });
      await loadSaved();
    },
    [loadSaved],
  );

  const handlePair = useCallback(async () => {
    setPairError(null);
    const parsed = parsePairingLink(pairLink);
    if (!parsed) {
      setPairError(t("layout.remoteHosts.pairInvalidLink"));
      return;
    }
    const cleanCode = pairCode.replace(/\D/g, "").trim();
    if (cleanCode.length < 4) {
      setPairError(t("layout.mobile.pairNeedCode"));
      return;
    }
    setPairing(true);
    try {
      const res = await api.remoteHosts.pair({
        endpoint: parsed.endpoint,
        nonce: parsed.nonce,
        code: cleanCode,
        alias: pairAlias.trim() || undefined,
      });
      if (!res.ok) {
        setPairError(res.error ?? "配对失败");
        return;
      }
      setPairLink("");
      setPairCode("");
      setPairAlias("");
      setPairSuccess(true);
      await loadSaved();
      if (res.host) {
        await api.remoteHosts.openWindow({ hostId: res.host.hostId });
        await loadSaved();
      }
    } catch (err) {
      setPairError((err as Error).message);
    } finally {
      setPairing(false);
    }
  }, [pairLink, pairCode, pairAlias, loadSaved, t]);

  return (
    <>
      <Dialog.Title>{t("layout.remoteHosts.title")}</Dialog.Title>
      <Dialog.Description>{t("layout.remoteHosts.desc")}</Dialog.Description>
      <Dialog.Close />

      {/* Saved remote computers */}
      <div className="mt-4">
        <div className="mb-2 text-xs font-medium text-content-muted">
          {t("layout.remoteHosts.saved", { n: saved.length })}
        </div>
        {saved.length === 0 ? (
          <div className="rounded border border-dashed border-edge px-3 py-3 text-center text-xs text-content-subtle">
            {t("layout.remoteHosts.empty")}
          </div>
        ) : (
          <ul className="space-y-1.5">
            {saved.map((h) => (
              <li
                key={h.hostId}
                className="flex items-center gap-2 rounded-lg border border-edge bg-surface-muted px-3 py-2"
              >
                <IconDeviceDesktop
                  size={16}
                  className={cn("shrink-0", h.windowOpen ? "text-accent" : "text-content-muted")}
                />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-xs font-medium text-content">{h.name}</div>
                  <div className="truncate font-mono text-[10.5px] text-content-subtle">
                    {h.endpoint}
                  </div>
                </div>
                <Button size="sm" variant={h.windowOpen ? "ghost" : "primary"} onClick={() => void handleOpen(h.hostId)}>
                  <IconExternalLink size={12} />
                  {h.windowOpen ? t("layout.remoteHosts.focus") : t("layout.remoteHosts.open")}
                </Button>
                <button
                  type="button"
                  onClick={() => void handleRemove(h.hostId)}
                  className="rounded p-1 text-content-subtle hover:bg-surface-hover hover:text-danger"
                  title={t("layout.remoteHosts.remove")}
                >
                  <IconTrash size={14} />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* VPS auto-discovery */}
      <div className="mt-4 rounded-lg border border-edge bg-surface-muted/30 p-3">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-medium text-content-muted">
            <IconServer size={13} />
            <span>{t("layout.remoteHosts.discoverTitle")}</span>
          </div>
          <button
            type="button"
            onClick={() => void discover()}
            disabled={discovering}
            className="flex items-center gap-1 text-[11px] text-accent hover:opacity-80 disabled:opacity-50"
          >
            <IconRefresh size={12} className={cn(discovering && "animate-spin")} />
            {t("layout.remoteHosts.discoverBtn")}
          </button>
        </div>
        {discoverError ? (
          <div className="text-[11px] leading-relaxed text-content-subtle">{discoverError}</div>
        ) : discovered.length === 0 ? (
          <div className="text-[11px] text-content-subtle">
            {discovering ? t("layout.generating") : t("layout.remoteHosts.discoverEmpty")}
          </div>
        ) : (
          <ul className="space-y-1.5">
            {discovered.map((h) => {
              const savedMatch = saved.find((s) => s.hostId === h.hostId);
              const fullEndpoint = discoverBase ? `${discoverBase}${h.path}` : h.path;
              return (
                <li
                  key={h.hostId}
                  className="flex items-center gap-2 rounded border border-edge bg-surface px-2.5 py-1.5 text-xs"
                >
                  <span
                    className={cn(
                      "h-2 w-2 shrink-0 rounded-full",
                      h.online ? "bg-success" : "bg-content-subtle",
                    )}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-content">{h.hostName}</div>
                    <div className="truncate font-mono text-[10px] text-content-subtle">
                      {fullEndpoint}
                    </div>
                  </div>
                  <span className="shrink-0 text-[10px] text-content-subtle">
                    {h.online ? t("layout.remoteHosts.online") : t("layout.remoteHosts.offline")}
                  </span>
                  {savedMatch ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={!h.online}
                      onClick={() => void handleOpen(savedMatch.hostId)}
                    >
                      {savedMatch.windowOpen
                        ? t("layout.remoteHosts.focus")
                        : t("layout.remoteHosts.open")}
                    </Button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => {
                        setPairLink(`${fullEndpoint}/?nonce=`);
                        setPairAlias(h.hostName);
                      }}
                      className="shrink-0 rounded border border-edge px-2 py-0.5 text-[11px] text-accent hover:bg-surface-hover"
                    >
                      +
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* Pair form */}
      <div className="mt-4 flex flex-col gap-2.5 rounded-lg border border-edge bg-surface-muted/30 p-3">
        <div className="text-xs font-medium text-content-muted">
          {t("layout.remoteHosts.pairTitle")}
        </div>
        <label className="flex flex-col gap-1">
          <span className="text-[11px] text-content-subtle">
            {t("layout.remoteHosts.pairLinkLabel")}
          </span>
          <input
            value={pairLink}
            onChange={(e) => setPairLink(e.target.value)}
            placeholder={t("layout.remoteHosts.pairLinkPlaceholder")}
            className="rounded-md border border-input-edge bg-surface px-2.5 py-1.5 font-mono text-xs text-content outline-none focus:border-accent"
            disabled={pairing}
          />
        </label>
        <div className="grid grid-cols-2 gap-2">
          <label className="flex flex-col gap-1">
            <span className="text-[11px] text-content-subtle">
              {t("layout.remoteHosts.pairCodeLabel")}
            </span>
            <input
              value={pairCode}
              onChange={(e) => setPairCode(e.target.value.replace(/\D/g, "").slice(0, 8))}
              inputMode="numeric"
              placeholder="••••••"
              className="rounded-md border border-input-edge bg-surface px-2.5 py-1.5 text-center font-mono text-sm tracking-[0.25em] text-content outline-none focus:border-accent"
              disabled={pairing}
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-[11px] text-content-subtle">
              {t("layout.remoteHosts.pairAliasLabel")}
            </span>
            <input
              value={pairAlias}
              onChange={(e) => setPairAlias(e.target.value)}
              placeholder={t("layout.hostNamePlaceholder")}
              maxLength={48}
              className="rounded-md border border-input-edge bg-surface px-2.5 py-1.5 text-xs text-content outline-none focus:border-accent"
              disabled={pairing}
            />
          </label>
        </div>
        {pairError && (
          <div className="flex items-start gap-1 text-[11px] leading-relaxed text-danger">
            <IconAlertCircle size={12} className="mt-0.5 shrink-0" />
            <span>{pairError}</span>
          </div>
        )}
        <div className="flex items-center justify-end gap-2">
          {pairSuccess && (
            <span className="flex items-center gap-1 text-xs text-success">
              <IconCheck size={13} />
              {t("layout.remoteHosts.pairSuccess")}
            </span>
          )}
          <Button size="sm" onClick={() => void handlePair()} disabled={pairing || !pairLink.trim()}>
            {pairing && <IconLoader2 size={13} className="animate-spin" />}
            {t("layout.remoteHosts.pairSubmit")}
          </Button>
        </div>
      </div>
    </>
  );
}
