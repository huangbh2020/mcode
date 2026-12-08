/**
 * PairingScreen — the pre-auth gate of the mobile/web shell.
 * Scroll-safe for small screens with software keyboard open, fully localized.
 */
import { useEffect, useMemo, useState } from "react";
import { cn } from "@renderer/lib/cn.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { IconKey, IconLoader2, IconAlertCircle, IconDeviceMobile } from "@renderer/lib/icons.js";
import { pairWithCode } from "@renderer/lib/webApi.js";

function readNonce(): string | null {
  try {
    return new URLSearchParams(window.location.search).get("nonce");
  } catch {
    return null;
  }
}

function defaultDeviceName(): string {
  const ua = navigator.userAgent;
  if (ua.includes("iPhone")) return "iPhone";
  if (ua.includes("iPad")) return "iPad";
  if (ua.includes("Android")) return "Android";
  return "Web Browser";
}

export function PairingScreen({ onPaired }: { onPaired: () => void }) {
  const { t } = useI18n();
  const nonce = useMemo(readNonce, []);
  const [code, setCode] = useState("");
  const [deviceName, setDeviceName] = useState(defaultDeviceName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setError(null);
  }, [code]);

  const submit = async () => {
    if (!nonce || busy) return;
    if (code.trim().length < 4) {
      setError(t("layout.mobile.pairNeedCode"));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await pairWithCode({
        nonce,
        code: code.trim(),
        deviceName: deviceName.trim() || defaultDeviceName(),
      });
      onPaired();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mobile-shell-root pb-safe-3 flex w-full flex-col overflow-y-auto bg-surface px-4 py-4 text-content">
      <div className="mx-auto my-auto flex w-full max-w-sm flex-col gap-3.5">
        <div className="flex items-center gap-3">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-surface-muted">
            <IconDeviceMobile size={22} className="text-accent" />
          </div>
          <div className="min-w-0">
            <h1 className="text-base font-semibold leading-tight">{t("layout.mobile.pairTitle")}</h1>
            <p className="mt-0.5 text-xs leading-snug text-content-muted">
              {nonce ? t("layout.mobile.pairSubtitle") : t("layout.mobile.pairMissingNonce")}
            </p>
          </div>
        </div>

        {nonce && (
          <div className="flex flex-col gap-3 rounded-2xl border border-edge bg-surface-muted/50 p-3.5">
            <label className="flex flex-col gap-1">
              <span className="text-[11px] font-medium text-content-muted">
                {t("layout.mobile.pairCodeLabel")}
              </span>
              <input
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 8))}
                inputMode="numeric"
                autoComplete="one-time-code"
                placeholder="••••••"
                className="w-full rounded-xl border border-input-edge bg-surface px-3 py-2.5 text-center font-mono text-xl tracking-[0.35em] text-content outline-none focus:border-accent"
                onKeyDown={(e) => {
                  if (e.key === "Enter") void submit();
                }}
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[11px] font-medium text-content-muted">
                {t("layout.mobile.pairDeviceLabel")}
              </span>
              <input
                value={deviceName}
                onChange={(e) => setDeviceName(e.target.value)}
                placeholder={t("layout.mobile.pairDevicePlaceholder")}
                className="w-full rounded-xl border border-input-edge bg-surface px-3 py-2 text-base text-content outline-none focus:border-accent"
              />
            </label>
            {error && (
              <div className="flex items-start gap-1.5 text-xs leading-relaxed text-danger">
                <IconAlertCircle size={14} className="mt-0.5 shrink-0" />
                <span>{error}</span>
              </div>
            )}
            <button
              type="button"
              onClick={() => void submit()}
              disabled={busy}
              className={cn(
                "flex h-10 items-center justify-center gap-1.5 rounded-xl bg-accent text-sm font-semibold text-surface",
                "active:opacity-85 disabled:cursor-not-allowed disabled:opacity-50",
              )}
            >
              {busy ? <IconLoader2 size={16} className="animate-spin" /> : <IconKey size={16} />}
              {busy ? t("layout.mobile.pairSubmitting") : t("layout.mobile.pairSubmit")}
            </button>
          </div>
        )}

        <p className="text-center text-xs text-content-subtle">
          {window.location.origin || t("layout.mobile.unknownServer")}
        </p>
      </div>
    </div>
  );
}
