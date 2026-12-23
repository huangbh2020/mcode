/**
 * MobileSettingsSheet — touch-first settings sheet for the mobile shell:
 * theme, visual style (classic/sketch), language (zh/en), chat text size,
 * live connection diagnostics + manual reconnect, share link, and unpair.
 */
import { useEffect, useState } from "react";
import { cn } from "@renderer/lib/cn.js";
import { api } from "@renderer/lib/api.js";
import { applyThemeClass } from "@renderer/lib/theme.js";
import {
  buildShareUrl,
  clearAuth,
  fetchGatewayHosts,
  getCurrentHostInfo,
  getMobileConnectionSnapshot,
  listSavedHosts,
  navigateToHost,
  onMobileConnectionState,
  reconnectMobileSse,
  type MobileConnectionSnapshot,
  type SavedWebHost,
} from "@renderer/lib/webApi.js";
import type { GatewayHostSummary } from "@contracts/mobile";
import { copyText } from "@renderer/lib/clipboard.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import type { MessageId } from "@renderer/lib/i18n/core.js";
import type { Locale } from "@contracts/ipc";
import type { ThemeName, ThemeStyle, SketchPalette } from "@contracts/theme";
import {
  IconX,
  IconSun,
  IconMoon,
  IconDeviceDesktop,
  IconUnlink,
  IconLink,
  IconCopy,
  IconCheck,
  IconRefresh,
} from "@renderer/lib/icons.js";

const THEME_OPTIONS: Array<{ value: ThemeName; labelKey: MessageId; icon: typeof IconSun }> = [
  { value: "system", labelKey: "layout.mobile.themeSystem", icon: IconDeviceDesktop },
  { value: "light", labelKey: "layout.mobile.themeLight", icon: IconSun },
  { value: "dark", labelKey: "layout.mobile.themeDark", icon: IconMoon },
];

const FONT_SIZE_OPTIONS: Array<{ px: number; labelKey: MessageId }> = [
  { px: 13, labelKey: "layout.mobile.fontSmall" },
  { px: 14, labelKey: "layout.mobile.fontMedium" },
  { px: 16, labelKey: "layout.mobile.fontLarge" },
];

const STYLE_OPTIONS: Array<{ value: ThemeStyle; labelKey: MessageId }> = [
  { value: "classic", labelKey: "layout.mobile.styleClassic" },
  { value: "sketch", labelKey: "layout.mobile.styleSketch" },
];

const SKETCH_PALETTE_OPTIONS: Array<{ value: SketchPalette; labelKey: MessageId; dot: string }> = [
  { value: "cotton", labelKey: "layout.mobile.sketchPaletteCotton", dot: "#2b5f9e" },
  { value: "washi", labelKey: "layout.mobile.sketchPaletteWashi", dot: "#1e6f5c" },
  { value: "stone", labelKey: "layout.mobile.sketchPaletteStone", dot: "#a84a30" },
];

const LOCALE_OPTIONS: Array<{ value: Locale; label: string }> = [
  { value: "zh", label: "中文" },
  { value: "en", label: "English" },
];

export function MobileSettingsSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useI18n();
  const locale = useSessionStore((s) => s.locale);
  const setLocale = useSessionStore((s) => s.setLocale);
  const themeStyle = useSessionStore((s) => s.themeStyle);
  const setThemeStyle = useSessionStore((s) => s.setThemeStyle);
  const sketchPalette = useSessionStore((s) => s.sketchPalette);
  const setSketchPalette = useSessionStore((s) => s.setSketchPalette);
  const chatFontSize = useSessionStore((s) => s.chatFontSize);
  const setChatFontSize = useSessionStore((s) => s.setChatFontSize);

  const [theme, setTheme] = useState<ThemeName>("system");
  const [unpairConfirm, setUnpairConfirm] = useState(false);
  const [linkCopied, setLinkCopied] = useState(false);
  const [conn, setConn] = useState<MobileConnectionSnapshot>(() => getMobileConnectionSnapshot());
  const [gatewayHosts, setGatewayHosts] = useState<GatewayHostSummary[] | null>(null);
  const [savedHosts, setSavedHosts] = useState<SavedWebHost[]>([]);
  const currentHost = getCurrentHostInfo();

  // Enter/exit slide animation
  const [mounted, setMounted] = useState(open);
  const [entered, setEntered] = useState(false);
  useEffect(() => {
    if (open) {
      setMounted(true);
      const id = requestAnimationFrame(() => setEntered(true));
      return () => cancelAnimationFrame(id);
    }
    setEntered(false);
    setUnpairConfirm(false);
    const timer = window.setTimeout(() => setMounted(false), 200);
    return () => clearTimeout(timer);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    void api.theme.get().then((s) => setTheme(s.theme)).catch(() => {});
    setSavedHosts(listSavedHosts());
    void fetchGatewayHosts().then(setGatewayHosts).catch(() => setGatewayHosts(null));
    return onMobileConnectionState(setConn);
  }, [open]);

  useEffect(() => {
    if (!linkCopied) return;
    const timer = window.setTimeout(() => setLinkCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [linkCopied]);

  if (!mounted) return null;

  const pickTheme = (next: ThemeName) => {
    setTheme(next);
    void api.theme.set({ theme: next }).then((s) => {
      applyThemeClass(s.effective);
    });
  };

  const unpair = () => {
    clearAuth();
    window.location.reload();
  };

  const copyShareLink = async () => {
    const url = buildShareUrl();
    if (!url) return;
    if (await copyText(url)) setLinkCopied(true);
    else console.error("copy share link failed");
  };

  const connLabel =
    conn.state === "connected"
      ? t("layout.mobile.connConnected")
      : conn.state === "offline"
        ? t("layout.mobile.connOffline")
        : conn.state === "connecting"
          ? t("layout.mobile.connConnecting")
          : t("layout.mobile.connReconnecting");

  return (
    <div className="fixed inset-0 z-50">
      <button
        type="button"
        aria-label={t("layout.mobile.close")}
        className={cn(
          "absolute inset-0 bg-black/45 transition-opacity duration-200",
          entered ? "opacity-100" : "opacity-0",
        )}
        onClick={onClose}
      />
      <div
        className={cn(
          "pb-safe-3 absolute inset-x-0 bottom-0 flex max-h-[84dvh] flex-col gap-3 overflow-y-auto rounded-t-2xl border-t border-edge bg-surface-muted p-3 text-content shadow-2xl",
          "transition-transform duration-200 ease-out",
          entered ? "translate-y-0" : "translate-y-full",
        )}
      >
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold">{t("layout.settings")}</h2>
          <button
            type="button"
            aria-label={t("layout.mobile.close")}
            onClick={onClose}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-content-muted active:bg-surface-hover"
          >
            <IconX size={16} />
          </button>
        </div>

        {/* Theme */}
        <div className="flex flex-col gap-1.5">
          <span className="text-[11px] font-medium text-content-muted">
            {t("layout.mobile.appearance")}
          </span>
          <div className="grid grid-cols-3 gap-1.5">
            {THEME_OPTIONS.map((opt) => {
              const Icon = opt.icon;
              const active = theme === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => pickTheme(opt.value)}
                  className={cn(
                    "flex h-11 items-center justify-center gap-1.5 rounded-xl border text-xs font-medium active:opacity-80",
                    active
                      ? "border-accent bg-accent/10 text-accent"
                      : "border-edge bg-surface/60 text-content-muted",
                  )}
                >
                  <Icon size={15} />
                  {t(opt.labelKey)}
                </button>
              );
            })}
          </div>
        </div>

        {/* Style + Language + Chat Font Size */}
        <div className="grid grid-cols-2 gap-3">
          <div className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-content-muted">
              {t("layout.mobile.themeStyle")}
            </span>
            <div className="flex rounded-xl border border-edge bg-surface/60 p-0.5">
              {STYLE_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setThemeStyle(opt.value)}
                  className={cn(
                    "h-9 flex-1 rounded-lg text-xs font-medium",
                    themeStyle === opt.value
                      ? "bg-surface-hover text-accent shadow-sm"
                      : "text-content-muted",
                  )}
                >
                  {t(opt.labelKey)}
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-content-muted">
              {t("layout.mobile.language")}
            </span>
            <div className="flex rounded-xl border border-edge bg-surface/60 p-0.5">
              {LOCALE_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => void setLocale(opt.value)}
                  className={cn(
                    "h-9 flex-1 rounded-lg text-xs font-medium",
                    locale === opt.value
                      ? "bg-surface-hover text-accent shadow-sm"
                      : "text-content-muted",
                  )}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Sketch palette picker (only shown when Sketch style is active) */}
        {themeStyle === "sketch" && (
          <div className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-content-muted">
              {t("settings.appearance.sketchPalette")}
            </span>
            <div className="flex rounded-xl border border-edge bg-surface/60 p-0.5">
              {SKETCH_PALETTE_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setSketchPalette(opt.value)}
                  className={cn(
                    "flex h-9 flex-1 items-center justify-center gap-1.5 rounded-lg text-xs font-medium",
                    sketchPalette === opt.value
                      ? "bg-surface-hover text-accent shadow-sm"
                      : "text-content-muted",
                  )}
                >
                  <span
                    className="h-2 w-2 rounded-full"
                    style={{ backgroundColor: opt.dot }}
                  />
                  {t(opt.labelKey)}
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="flex flex-col gap-1.5">
          <span className="text-xs font-medium text-content-muted">
            {t("layout.mobile.fontSize")}
          </span>
          <div className="grid grid-cols-3 gap-1.5 rounded-xl border border-edge bg-surface/60 p-0.5">
            {FONT_SIZE_OPTIONS.map((opt) => {
              const active = chatFontSize === opt.px;
              return (
                <button
                  key={opt.px}
                  type="button"
                  onClick={() => void setChatFontSize(opt.px)}
                  className={cn(
                    "h-9 rounded-lg text-xs font-medium",
                    active ? "bg-surface-hover text-accent shadow-sm" : "text-content-muted",
                  )}
                >
                  {t(opt.labelKey)}
                </button>
              );
            })}
          </div>
        </div>

        {/* Host switcher (shown when running behind the shared VPS gateway or
            when multiple computers have been paired in this browser) */}
        {(gatewayHosts && gatewayHosts.length > 0) || savedHosts.length > 1 ? (
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-content-muted">
                {t("layout.mobile.switchHost")}
              </span>
              {currentHost.isGateway && (
                <a
                  href="/"
                  className="text-[11px] font-medium text-accent active:opacity-75"
                >
                  {t("layout.mobile.allHostsPage")}
                </a>
              )}
            </div>
            <div className="flex flex-col gap-1.5">
              {(gatewayHosts && gatewayHosts.length > 0
                ? gatewayHosts
                : savedHosts.map((h) => ({
                    hostId: h.hostId,
                    hostName: h.hostName,
                    online: true,
                    path: h.basePath || `/h/${h.hostId}`,
                  }))
              ).map((h) => {
                const isCurrent = h.hostId === currentHost.hostId;
                return (
                  <button
                    key={h.hostId}
                    type="button"
                    disabled={isCurrent || !h.online}
                    onClick={() => navigateToHost(h.hostId)}
                    className={cn(
                      "flex items-center gap-2 rounded-xl border px-3 py-2 text-left text-xs",
                      isCurrent
                        ? "border-accent bg-accent/10 text-content"
                        : h.online
                          ? "border-edge bg-surface/60 text-content active:bg-surface-hover"
                          : "border-edge/60 bg-surface/30 text-content-subtle opacity-60",
                    )}
                  >
                    <span
                      className={cn(
                        "h-2 w-2 shrink-0 rounded-full",
                        h.online ? "bg-success" : "bg-content-subtle",
                      )}
                    />
                    <span className="min-w-0 flex-1 truncate font-medium">{h.hostName}</span>
                    <span className="shrink-0 text-[10.5px] text-content-subtle">
                      {isCurrent
                        ? t("layout.mobile.currentHost")
                        : h.online
                          ? t("layout.mobile.hostOnline")
                          : t("layout.mobile.hostOffline")}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}

        {/* Connection diagnostics + share link + unpair */}
        <div className="flex flex-col gap-2">
          <span className="text-xs font-medium text-content-muted">
            {t("layout.mobile.connection")}
          </span>
          <div className="flex items-center gap-2 rounded-xl border border-edge bg-surface/60 px-3 py-2.5 text-xs">
            <span
              className={cn(
                "h-2 w-2 shrink-0 rounded-full",
                conn.state === "connected"
                  ? "bg-success"
                  : conn.state === "offline"
                    ? "bg-danger"
                    : "bg-warning",
              )}
            />
            <div className="min-w-0 flex-1">
              <div className="font-medium text-content">{connLabel}</div>
              <div className="mt-0.5 flex items-center gap-1 truncate text-[11px] text-content-subtle">
                <IconLink size={12} className="shrink-0" />
                <span className="truncate">
                  {t("layout.mobile.connectedTo", {
                    origin: window.location.origin || t("layout.mobile.unknownServer"),
                  })}
                </span>
              </div>
            </div>
            <button
              type="button"
              onClick={reconnectMobileSse}
              className="flex h-8 shrink-0 items-center gap-1 rounded-lg border border-edge bg-surface px-2.5 text-[11px] font-medium text-content-muted active:bg-surface-hover"
            >
              <IconRefresh size={13} />
              {t("layout.mobile.reconnectNow")}
            </button>
          </div>

          <button
            type="button"
            onClick={() => void copyShareLink()}
            className="flex h-10 items-center justify-center gap-1.5 rounded-xl border border-edge bg-surface/50 px-3 text-xs font-medium text-content active:bg-surface-hover"
          >
            {linkCopied ? <IconCheck size={15} className="text-success" /> : <IconCopy size={15} />}
            {linkCopied ? t("settings.mobile.copyLinkDone") : t("settings.mobile.copyLink")}
          </button>
          <p className="text-[11px] leading-relaxed text-content-subtle">
            {t("settings.mobile.shareLinkHint")}
          </p>

          {unpairConfirm ? (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={unpair}
                className="flex h-10 flex-1 items-center justify-center rounded-xl bg-danger px-3 text-xs font-semibold text-surface active:opacity-85"
              >
                {t("layout.mobile.unpairConfirm")}
              </button>
              <button
                type="button"
                onClick={() => setUnpairConfirm(false)}
                className="flex h-10 flex-1 items-center justify-center rounded-xl border border-edge px-3 text-xs font-medium text-content-muted active:bg-surface-hover"
              >
                {t("layout.mobile.cancel")}
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setUnpairConfirm(true)}
              className="flex h-10 items-center justify-center gap-1.5 rounded-xl border border-edge px-3 text-xs font-medium text-danger active:bg-surface-hover"
            >
              <IconUnlink size={15} />
              {t("layout.mobile.unpair")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
