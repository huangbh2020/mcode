/**
 * RemoteConnectPanel — the "remote access" sub-panel of the connect-phone
 * dialog.
 *
 * Lets the user configure a VPS for SSH-based relay access. Once connected,
 * the phone can reach the desktop from anywhere (not just the LAN) through
 * the VPS. The panel handles: VPS config form, connect/disconnect, status
 * display, and QR-code + pairing link when connected.
 *
 * Relay state arrives via `api.on.relayEvent` (pushed from main), so the
 * panel reflects connection/forwarder/error state without polling.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import QRCode from "qrcode";
import { Button, Select, Switch } from "@renderer/components/ui/index.js";
import { cn } from "@renderer/lib/cn.js";
import {
  IconCopy,
  IconRefresh,
  IconServer,
  IconLoader2,
  IconAlertCircle,
  IconCheck,
  IconChevronDown,
  IconWorld,
} from "@renderer/lib/icons.js";
import { api } from "@renderer/lib/api.js";
import { copyText } from "@renderer/lib/clipboard.js";
import type { RelayStatus, RelayVpsConfig, RelayForwarderChoice } from "@contracts/ipc";
import { RELAY_AUTO_START_SETTING_KEY } from "@contracts/relay";
import { useI18n } from "@renderer/lib/i18n/index.js";

const STATE_LABELS: Record<RelayStatus["state"], string> = {
  idle: "未连接",
  connecting: "正在连接服务器…",
  deploying: "正在部署转发服务…",
  connected: "已连接",
  error: "连接失败",
};

/** Options for the forwarder selector. Labels resolve the "auto" choice
 *  differently per locale, so they go through t(). */
const FORWARDER_OPTIONS: ReadonlyArray<{ value: RelayForwarderChoice; labelKey: "layout.relayForwarderAuto" | "layout.relayForwarderSocat" | "layout.relayForwarderPython3" }> = [
  { value: "auto", labelKey: "layout.relayForwarderAuto" },
  { value: "socat", labelKey: "layout.relayForwarderSocat" },
  { value: "python3", labelKey: "layout.relayForwarderPython3" },
];

export function RemoteConnectPanel() {
  const { t } = useI18n();
  const [status, setStatus] = useState<RelayStatus | null>(null);
  const [config, setConfig] = useState<RelayVpsConfig | null>(null);
  const [autoStart, setAutoStart] = useState(false);
  const [form, setForm] = useState({
    host: "",
    sshPort: "22",
    username: "root",
    password: "",
    privateKeyPath: "",
    publicPort: "7331",
    publicUrl: "",
    forwarder: "auto" as RelayForwarderChoice,
  });
  const formHydratedRef = useRef(false);
  const [pairingCode, setPairingCode] = useState<string | null>(null);
  const [pairingUrl, setPairingUrl] = useState<string | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const pollTimer = useRef<ReturnType<typeof setInterval> | null>(null);

  // Subscribe to relay events.
  useEffect(() => {
    const unsub = api.on.relayEvent((msg) => {
      setStatus(msg.status);
    });
    return unsub;
  }, []);

  // Load initial config + status ONCE; subsequent polls only refresh status so
  // unsaved form edits are NEVER overwritten every 3 seconds.
  const loadInitial = useCallback(async () => {
    try {
      const [s, c, as] = await Promise.all([
        api.relay.status(),
        api.relay.getConfig(),
        api.setting.get({ key: RELAY_AUTO_START_SETTING_KEY }),
      ]);
      setStatus(s);
      setConfig(c.config);
      setAutoStart(as.value === "1");
      if (c.config && !formHydratedRef.current) {
        formHydratedRef.current = true;
        setForm({
          host: c.config.host,
          sshPort: String(c.config.sshPort),
          username: c.config.username,
          password: c.config.password,
          privateKeyPath: c.config.privateKeyPath ?? "",
          publicPort: String(c.config.publicPort),
          publicUrl: c.config.publicUrl ?? "",
          forwarder: c.config.forwarder ?? "auto",
        });
        if (
          c.config.privateKeyPath?.trim() ||
          c.config.publicUrl?.trim() ||
          (c.config.publicPort && c.config.publicPort !== 7331) ||
          (c.config.forwarder && c.config.forwarder !== "auto")
        ) {
          setAdvancedOpen(true);
        }
      }
    } catch {
      // ignore
    }
  }, []);

  const refreshStatusOnly = useCallback(async () => {
    try {
      const s = await api.relay.status();
      setStatus(s);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    void loadInitial();
  }, [loadInitial]);

  // Generate pairing when connected. `force` voids the pending pairing and
  // issues a fresh code — the manual refresh button passes it (without it,
  // startPairing reuses the pending pairing within its TTL and the UI shows
  // the identical QR/code, i.e. a visible no-op).
  const generatePairing = useCallback(async (endpoint: string, force = false) => {
    try {
      const res = await api.mobile.startPairing({ mode: "remote", endpoint, force });
      setPairingUrl(res.pairing.qrUrl);
      setPairingCode(res.pairing.code);
      const dataUrl = await QRCode.toDataURL(res.pairing.qrUrl, {
        margin: 1,
        width: 220,
        color: { dark: "#0b0b0c", light: "#ffffff" },
      });
      setQrDataUrl(dataUrl);
    } catch (err) {
      console.error("remote pairing failed", err);
    }
  }, []);

  useEffect(() => {
    if (status?.state === "connected" && status.endpoint && !pairingUrl) {
      void generatePairing(status.endpoint);
    }
    if (status?.state !== "connected") {
      setPairingUrl(null);
      setPairingCode(null);
      setQrDataUrl(null);
    }
  }, [status, pairingUrl, generatePairing]);

  // Poll status while not connected (never touches the user's form inputs).
  useEffect(() => {
    if (status?.state === "connected") {
      if (pollTimer.current) clearInterval(pollTimer.current);
      return;
    }
    pollTimer.current = setInterval(() => void refreshStatusOnly(), 3000);
    return () => {
      if (pollTimer.current) clearInterval(pollTimer.current);
    };
  }, [status, refreshStatusOnly]);

  const handleConnect = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    try {
      // Save config first.
      await api.relay.saveConfig({
        host: form.host.trim(),
        sshPort: parseInt(form.sshPort, 10) || 22,
        username: form.username.trim() || "root",
        password: form.password,
        privateKeyPath: form.privateKeyPath.trim() || undefined,
        publicPort: parseInt(form.publicPort, 10) || 7331,
        publicUrl: form.publicUrl.trim() || undefined,
        forwarder: form.forwarder,
      });
      const result = await api.relay.connect();
      if (!result.ok) {
        console.error("relay connect failed:", result.error);
      }
    } finally {
      setBusy(false);
    }
  }, [form, busy]);

  const handleDisconnect = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    try {
      await api.relay.disconnect();
    } finally {
      setBusy(false);
    }
  }, [busy]);

  /** Persist the "start on launch" preference. */
  const handleAutoStartChange = useCallback(async (checked: boolean) => {
    setAutoStart(checked);
    try {
      await api.setting.set({ key: RELAY_AUTO_START_SETTING_KEY, value: checked ? "1" : "0" });
    } catch (err) {
      console.error("set autoStart failed", err);
    }
  }, []);

  const copyLink = useCallback(async () => {
    if (!pairingUrl) return;
    const ok = await copyText(pairingUrl);
    if (ok) setCopied(true);
    else console.error("copy pairing link failed");
  }, [pairingUrl]);

  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(t);
  }, [copied]);

  const handleRefreshPairing = useCallback(() => {
    if (status?.endpoint) void generatePairing(status.endpoint, true);
  }, [status, generatePairing]);

  const isConnected = status?.state === "connected";
  const isBusy =
    status?.state === "connecting" ||
    status?.state === "deploying" ||
    busy;

  const inputCls =
    "h-8 rounded-lg border border-input-edge bg-surface px-2.5 text-xs text-content outline-none focus:border-accent disabled:opacity-60";

  return (
    <div className="flex flex-col gap-3">
      {/* Compact info banner + auto-connect switch in one clean row */}
      <div className="flex items-center gap-3 rounded-lg border border-edge bg-surface-muted/40 px-3 py-2 text-[11px] leading-snug text-content-muted">
        <IconServer size={14} className="shrink-0 text-accent" />
        <span className="min-w-0 flex-1">
          通过自有 VPS 转发，多台电脑可共用同一端口（推荐 <code className="font-mono text-content">python3</code> 共享网关）。
        </span>
        <label className="flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap border-l border-edge pl-3">
          <span className="text-[11px] text-content-muted">{t("layout.relayAutoStartShort")}</span>
          <Switch checked={autoStart} onCheckedChange={handleAutoStartChange} label={t("layout.relayAutoStart")} />
        </label>
      </div>

      {/* Compact 2-column VPS config form (collapsed advanced section) */}
      {!isConnected && (
        <div className="flex flex-col gap-2.5 rounded-xl border border-edge bg-surface-muted/25 p-3">
          <div className="grid grid-cols-[1fr_92px] gap-2.5">
            <label className="flex flex-col gap-1">
              <span className="text-[11px] font-medium text-content-muted">服务器 IP / 域名</span>
              <input
                value={form.host}
                onChange={(e) => setForm({ ...form, host: e.target.value })}
                placeholder="1.2.3.4 或 vps.example.com"
                className={inputCls}
                disabled={isBusy}
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[11px] font-medium text-content-muted">SSH 端口</span>
              <input
                value={form.sshPort}
                onChange={(e) => setForm({ ...form, sshPort: e.target.value.replace(/\D/g, "") })}
                className={cn(inputCls, "font-mono")}
                disabled={isBusy}
              />
            </label>
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <label className="flex flex-col gap-1">
              <span className="text-[11px] font-medium text-content-muted">用户名</span>
              <input
                value={form.username}
                onChange={(e) => setForm({ ...form, username: e.target.value })}
                className={inputCls}
                disabled={isBusy}
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[11px] font-medium text-content-muted">密码</span>
              <input
                type="password"
                value={form.password}
                onChange={(e) => setForm({ ...form, password: e.target.value })}
                placeholder="SSH 登录密码（或私钥口令）"
                className={inputCls}
                disabled={isBusy}
              />
            </label>
          </div>

          {/* Collapsible advanced options */}
          <div className="border-t border-edge/70 pt-2">
            <button
              type="button"
              onClick={() => setAdvancedOpen((v) => !v)}
              className="flex w-full items-center gap-1.5 text-left text-[11px] font-medium text-content-muted hover:text-content"
            >
              <IconChevronDown
                size={13}
                className={cn("shrink-0 transition-transform", advancedOpen && "rotate-180")}
              />
              <span>{t("layout.relayAdvanced")}</span>
              {!advancedOpen && (
                <span className="ml-auto truncate text-[10.5px] font-normal text-content-subtle">
                  {t("layout.relayAdvancedHint")}
                </span>
              )}
            </button>

            {advancedOpen && (
              <div className="mt-2.5 grid grid-cols-2 gap-2.5">
                <label className="col-span-2 flex flex-col gap-1">
                  <span className="text-[11px] font-medium text-content-muted">
                    {t("layout.mobile.relayKeyPath")}
                  </span>
                  <input
                    value={form.privateKeyPath}
                    onChange={(e) => setForm({ ...form, privateKeyPath: e.target.value })}
                    placeholder={t("layout.mobile.relayKeyPathPlaceholder")}
                    className={cn(inputCls, "font-mono")}
                    disabled={isBusy}
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-[11px] font-medium text-content-muted">公网端口</span>
                  <input
                    value={form.publicPort}
                    onChange={(e) => setForm({ ...form, publicPort: e.target.value.replace(/\D/g, "") })}
                    className={cn(inputCls, "font-mono")}
                    disabled={isBusy}
                  />
                </label>
                <div className="flex flex-col gap-1">
                  <span className="text-[11px] font-medium text-content-muted">
                    {t("layout.relayForwarder")}
                  </span>
                  <Select.Root
                    value={form.forwarder}
                    onValueChange={(v) => setForm({ ...form, forwarder: v as RelayForwarderChoice })}
                    disabled={isBusy}
                  >
                    <Select.Trigger className="h-8 w-full justify-between px-2.5 text-xs">
                      <Select.Value>
                        {(val: string) =>
                          t(FORWARDER_OPTIONS.find((o) => o.value === val)?.labelKey ?? "layout.relayForwarderAuto")
                        }
                      </Select.Value>
                    </Select.Trigger>
                    <Select.Portal>
                      <Select.Positioner>
                        <Select.Popup>
                          <Select.List>
                            {FORWARDER_OPTIONS.map((opt) => (
                              <Select.Item key={opt.value} value={opt.value}>
                                <Select.ItemText>{t(opt.labelKey)}</Select.ItemText>
                              </Select.Item>
                            ))}
                          </Select.List>
                        </Select.Popup>
                      </Select.Positioner>
                    </Select.Portal>
                  </Select.Root>
                </div>
                <label className="col-span-2 flex flex-col gap-1">
                  <span className="text-[11px] font-medium text-content-muted">
                    {t("layout.mobile.relayPublicUrl")}
                  </span>
                  <input
                    value={form.publicUrl}
                    onChange={(e) => setForm({ ...form, publicUrl: e.target.value })}
                    placeholder={t("layout.mobile.relayPublicUrlPlaceholder")}
                    className={inputCls}
                    disabled={isBusy}
                  />
                  <span className="text-[10.5px] leading-snug text-content-subtle">
                    {t("layout.mobile.relayPublicUrlHint")}
                  </span>
                </label>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Status + connect/disconnect */}
      <div className="flex items-center gap-3 rounded-lg border border-edge bg-surface-muted/50 px-3 py-2">
        <span
          className={cn(
            "h-2 w-2 shrink-0 rounded-full",
            isConnected ? "bg-success" : isBusy ? "bg-warning" : status?.state === "error" ? "bg-danger" : "bg-content-subtle",
          )}
        />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-xs font-medium text-content">
            <span>{status ? STATE_LABELS[status.state] : "加载中…"}</span>
            {status?.forwarderType && (
              <span className="rounded bg-surface px-1.5 py-0.5 text-[10px] font-normal text-content-subtle">
                {status.forwarderType === "gateway" ? "共享多主机网关" : status.forwarderType}
              </span>
            )}
          </div>
          {status?.endpoint && (
            <div className="truncate font-mono text-[11px] text-content-subtle">{status.endpoint}</div>
          )}
          {status?.error && (
            <div className="mt-0.5 flex items-start gap-1 text-[11px] leading-snug text-danger">
              <IconAlertCircle size={11} className="mt-0.5 shrink-0" />
              <span>{status.error}</span>
            </div>
          )}
        </div>
        {isConnected ? (
          <Button variant="ghost" size="sm" onClick={() => void handleDisconnect()} disabled={busy}>
            断开
          </Button>
        ) : status?.state === "connecting" || status?.state === "deploying" ? (
          <Button variant="ghost" size="sm" onClick={() => void handleDisconnect()} disabled={busy}>
            <IconLoader2 size={14} className="animate-spin" />
            {t("common.cancel")}
          </Button>
        ) : (
          <Button
            size="sm"
            onClick={() => void handleConnect()}
            disabled={isBusy || !form.host.trim()}
          >
            <IconWorld size={14} />
            连接
          </Button>
        )}
      </div>

      {/* Pairing section (only when connected) */}
      {isConnected && pairingUrl && (
        <div className="flex gap-5 rounded-xl border border-edge bg-surface-muted/20 p-3.5">
          <div className="flex shrink-0 flex-col items-center gap-2">
            <div className="rounded-lg border border-edge bg-white p-2 shadow-sm">
              {qrDataUrl ? (
                <img src={qrDataUrl} alt="远程配对二维码" className="h-[144px] w-[144px]" />
              ) : (
                <div className="flex h-[144px] w-[144px] items-center justify-center text-xs text-content-subtle">
                  生成中…
                </div>
              )}
            </div>
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() => void handleRefreshPairing()}
                className="flex items-center gap-1 text-xs text-content-muted hover:text-content"
              >
                <IconRefresh size={12} /> 刷新
              </button>
              <button
                type="button"
                onClick={() => void copyLink()}
                className="flex items-center gap-1 text-xs text-content-muted hover:text-content"
              >
                {copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
                {copied ? "已复制" : "复制链接"}
              </button>
            </div>
          </div>
          <div className="flex min-w-0 flex-1 flex-col justify-center">
            <div className="text-xs text-content-muted">验证码</div>
            <div className="mt-1 font-mono text-3xl font-bold tracking-[0.28em] text-content">
              {pairingCode ?? "------"}
            </div>
            <ol className="mt-3 list-inside list-decimal space-y-0.5 text-[11px] leading-relaxed text-content-muted">
              <li>手机扫码或在浏览器打开配对链接</li>
              <li>输入上方 6 位验证码完成配对</li>
              <li>也可在另一台电脑「远程电脑」中直接发现并配对</li>
            </ol>
          </div>
        </div>
      )}
    </div>
  );
}
