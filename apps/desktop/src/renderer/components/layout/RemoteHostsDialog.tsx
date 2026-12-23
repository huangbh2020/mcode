/**
 * RemoteHostsDialog — panel for connecting to another Mcode computer
 * (via the shared VPS gateway or LAN) in an independent Electron window.
 * Embedded as a tab inside the unified Devices & Remote dialog
 * (`MobileConnectDialog.tsx`).
 */
import { useCallback, useEffect, useState } from "react";
import { Button } from "@renderer/components/ui/index.js";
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
import { api } from "@renderer/lib/api.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import type { GatewayHostSummary, RemoteHost } from "@contracts/mobile";

type SavedHostRow = RemoteHost & { windowOpen: boolean };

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

export function RemoteHostsPanel({
  open,
  onChanged,
  onOpenRemoteAccess,
}: {
  open: boolean;
  onChanged: () => void;
  onOpenRemoteAccess?: () => void;
}) {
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
    <div className="flex flex-col gap-3.5">
      <div className="text-[11px] leading-relaxed text-content-subtle">
        {t("layout.remoteHosts.desc")}
      </div>

      {/* Saved remote computers */}
      <div>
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
      <div className="rounded-lg border border-edge bg-surface-muted/30 p-3">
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
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] leading-relaxed text-content-subtle">
            <span>{discoverError}</span>
            {onOpenRemoteAccess && (
              <button
                type="button"
                onClick={onOpenRemoteAccess}
                className="font-medium text-accent hover:underline"
              >
                {t("layout.remoteAccess")}
              </button>
            )}
          </div>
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
      <div className="flex flex-col gap-2.5 rounded-lg border border-edge bg-surface-muted/30 p-3">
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
    </div>
  );
}
