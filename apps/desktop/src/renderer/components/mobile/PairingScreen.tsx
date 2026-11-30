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
    <div className="mobile-shell-root pb-safe-6 flex w-full flex-col overflow-y-auto bg-surface px-6 py-8 text-content">
      <div className="mx-auto my-auto flex w-full max-w-sm flex-col gap-5">
        <div className="flex flex-col items-center gap-2 text-center">
          <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-surface-muted">
            <IconDeviceMobile size={28} className="text-accent" />
          </div>
          <h1 className="text-lg font-semibold">{t("layout.mobile.pairTitle")}</h1>
          <p className="text-sm leading-relaxed text-content-muted">
            {nonce ? t("layout.mobile.pairSubtitle") : t("layout.mobile.pairMissingNonce")}
          </p>
        </div>

        {nonce && (
          <div className="flex flex-col gap-3.5 rounded-2xl border border-edge bg-surface-muted/50 p-4">
            <label className="flex flex-col gap-1.5">
              <span className="text-xs font-medium text-content-muted">
                {t("layout.mobile.pairCodeLabel")}
              </span>
              <input
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 8))}
                inputMode="numeric"
                autoComplete="one-time-code"
                placeholder="••••••"
                className="w-full rounded-xl border border-input-edge bg-surface px-3 py-3 text-center font-mono text-xl tracking-[0.4em] text-content outline-none focus:border-accent"
                onKeyDown={(e) => {
                  if (e.key === "Enter") void submit();
                }}
              />
            </label>
            <label className="flex flex-col gap-1.5">
              <span className="text-xs font-medium text-content-muted">
                {t("layout.mobile.pairDeviceLabel")}
              </span>
              <input
                value={deviceName}
                onChange={(e) => setDeviceName(e.target.value)}
                placeholder={t("layout.mobile.pairDevicePlaceholder")}
                className="w-full rounded-xl border border-input-edge bg-surface px-3 py-2.5 text-base text-content outline-none focus:border-accent"
              />
            </label>
            {error && (
              <div className="flex items-start gap-1.5 text-xs leading-relaxed text-danger">
                <IconAlertCircle size={15} className="mt-0.5 shrink-0" />
                <span>{error}</span>
              </div>
            )}
            <button
              type="button"
              onClick={() => void submit()}
              disabled={busy}
              className={cn(
                "flex h-11 items-center justify-center gap-1.5 rounded-xl bg-accent text-sm font-semibold text-surface",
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
