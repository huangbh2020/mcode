/**
 * Modal dialog for capturing the host machine's currently signed-in `agy`
 * Google OAuth credential into an isolated, switchable Antigravity account.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { AntigravityGoogleLoginProbeResult } from "@contracts/ipc";
import { cn } from "@renderer/lib/cn.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import {
  IconAlertCircle,
  IconLoader2,
  IconRefresh,
  IconShieldCheck,
  IconX,
} from "@renderer/lib/icons.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { useSuppressBrowserView } from "@renderer/hooks/useSuppressBrowserView.js";

function suggestNameFromEmail(hint: string | undefined): string {
  if (!hint) return "";
  const at = hint.indexOf("@");
  return at > 0 ? hint.slice(0, at) : "";
}

const CODE_CLS =
  "mx-0.5 rounded bg-surface-muted px-1.5 py-0.5 font-mono text-[11px] text-content";

export function AntigravityAccountDialog({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const antigravityAccounts = useSessionStore((s) => s.antigravityAccounts);
  const reloadAntigravityAccounts = useSessionStore((s) => s.reloadAntigravityAccounts);
  const selectAntigravityAccount = useSessionStore((s) => s.selectAntigravityAccount);

  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [probing, setProbing] = useState(false);
  const [probe, setProbe] = useState<AntigravityGoogleLoginProbeResult | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);

  useSuppressBrowserView(open);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const runProbe = useCallback(async () => {
    setProbing(true);
    try {
      const res = await window.api.antigravity.probeGoogleLogin();
      if (mountedRef.current) setProbe(res);
    } catch (err) {
      if (mountedRef.current) {
        setProbe({
          ok: false,
          found: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    } finally {
      if (mountedRef.current) setProbing(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setSaving(false);
    setProbe(null);
    void runProbe();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose, runProbe]);

  const suggestedName = useMemo(() => suggestNameFromEmail(probe?.hint), [probe?.hint]);

  const duplicateAccount = useMemo(() => {
    const hint = probe?.hint?.trim().toLowerCase();
    if (!hint) return undefined;
    return antigravityAccounts.find(
      (a) => a.method === "oauth-personal" && a.hint?.trim().toLowerCase() === hint,
    );
  }, [antigravityAccounts, probe?.hint]);

  if (!open) return null;

  const canCapture = probe?.ok === true && probe.found === true;

  const handleApplySuggestedName = () => {
    if (!suggestedName) return;
    setName(suggestedName);
    setError(null);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canCapture || !name.trim() || saving) return;
    setError(null);
    setSaving(true);
    try {
      const res = await window.api.antigravity.captureGoogleAccount({ name: name.trim() });
      if (!res.ok || !res.account) {
        setError(res.error ?? t("chat.agyAccount.captureFailed"));
        return;
      }
      await reloadAntigravityAccounts();
      await selectAntigravityAccount(res.account.id);
      setName("");
      setError(null);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[1px]"
      onMouseDown={onClose}
    >
      <div
        className="w-full max-w-md overflow-hidden rounded-2xl border border-edge bg-surface shadow-2xl"
        onMouseDown={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-edge/70 px-5 py-4">
          <div className="flex min-w-0 items-start gap-3">
            <span className="mt-0.5 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-accent/12 text-accent">
              <IconShieldCheck size={17} />
            </span>
            <div className="min-w-0">
              <h3 className="text-sm font-semibold text-content">
                {t("chat.agyAccount.dialogTitle")}
              </h3>
              <p className="mt-0.5 text-xs text-content-subtle">
                {t("chat.agyAccount.dialogSubtitle")}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("chat.agyAccount.cancel")}
            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-content-subtle transition-colors hover:bg-surface-hover hover:text-content"
          >
            <IconX size={15} />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)}>
          <div className="space-y-4 px-5 py-4">
            {/* Local credential live probe status card */}
            {probing && !probe ? (
              <div className="flex items-center gap-2.5 rounded-xl border border-edge/80 bg-surface-muted/40 px-3.5 py-3 text-xs text-content-muted">
                <IconLoader2 size={14} className="shrink-0 animate-spin text-accent" />
                <span>{t("chat.agyAccount.probing")}</span>
              </div>
            ) : canCapture ? (
              <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/[0.06] px-3.5 py-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 text-xs font-medium text-emerald-600 dark:text-emerald-400">
                      <span className="inline-block h-2 w-2 shrink-0 rounded-full bg-emerald-500" />
                      <span>{t("chat.agyAccount.probeFound")}</span>
                    </div>
                    <div className="mt-1 truncate font-mono text-xs text-content">
                      {probe.hint ?? t("chat.agyAccount.probeFallbackHint")}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void runProbe()}
                    disabled={probing}
                    title={t("chat.agyAccount.reprobe")}
                    aria-label={t("chat.agyAccount.reprobe")}
                    className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-content-subtle transition-colors hover:bg-surface-hover hover:text-content disabled:opacity-50"
                  >
                    <IconRefresh size={13} className={cn(probing && "animate-spin")} />
                  </button>
                </div>
                {duplicateAccount && (
                  <p className="mt-2 border-t border-emerald-500/20 pt-2 text-[11px] text-amber-600 dark:text-amber-400">
                    {t("chat.agyAccount.duplicateHint", { name: duplicateAccount.name })}
                  </p>
                )}
              </div>
            ) : (
              <div className="rounded-xl border border-amber-500/35 bg-amber-500/[0.07] px-3.5 py-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 items-start gap-2">
                    <IconAlertCircle
                      size={15}
                      className="mt-0.5 shrink-0 text-amber-600 dark:text-amber-400"
                    />
                    <div className="min-w-0">
                      <div className="text-xs font-medium text-amber-700 dark:text-amber-300">
                        {t("chat.agyAccount.probeNotFound")}
                      </div>
                      <p className="mt-1 text-[11px] leading-relaxed text-content-muted">
                        {probe?.error || (
                          <>
                            {t("chat.agyAccount.probeNotFoundGuidePrefix")}
                            <code className={CODE_CLS}>agy</code>
                            {t("chat.agyAccount.probeNotFoundGuideSuffix")}
                          </>
                        )}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void runProbe()}
                    disabled={probing}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-edge bg-surface px-2 py-1 text-[11px] font-medium text-content-muted transition-colors hover:bg-surface-hover hover:text-content disabled:opacity-50"
                  >
                    <IconRefresh size={12} className={cn(probing && "animate-spin")} />
                    <span>{t("chat.agyAccount.reprobe")}</span>
                  </button>
                </div>
              </div>
            )}

            {/* Account name input */}
            <div>
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <label className="text-xs font-medium text-content">
                  {t("chat.agyAccount.nameLabel")}
                </label>
                {canCapture && suggestedName && name.trim() !== suggestedName && (
                  <button
                    type="button"
                    onClick={handleApplySuggestedName}
                    className="rounded-full border border-edge/80 bg-surface-muted/70 px-2 py-0.5 text-[11px] text-content-muted transition-colors hover:border-accent/40 hover:bg-accent/10 hover:text-accent"
                  >
                    {t("chat.agyAccount.useSuggestedName", { name: suggestedName })}
                  </button>
                )}
              </div>
              <input
                ref={inputRef}
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t("chat.agyAccount.namePlaceholder")}
                className="w-full rounded-xl border border-edge bg-surface-muted/50 px-3 py-2 text-xs text-content outline-none transition-colors placeholder:text-content-subtle/70 focus:border-accent focus:bg-surface"
                required
                autoFocus
              />
            </div>

            {/* Structured multi-account guide */}
            <div className="rounded-xl border border-edge/70 bg-surface-muted/35 px-3.5 py-2.5 text-[11px] leading-relaxed text-content-muted">
              <div className="mb-1 font-medium text-content-muted">
                {t("chat.agyAccount.guideTitle")}
              </div>
              <ul className="space-y-1">
                <li className="flex items-start gap-1.5">
                  <span className="mt-1.5 inline-block h-1 w-1 shrink-0 rounded-full bg-content-subtle" />
                  <span>
                    {t("chat.agyAccount.guideIsolatedPrefix")}
                    <code className={CODE_CLS}>--gemini-dir</code>
                    {t("chat.agyAccount.guideIsolatedSuffix")}
                  </span>
                </li>
                <li className="flex items-start gap-1.5">
                  <span className="mt-1.5 inline-block h-1 w-1 shrink-0 rounded-full bg-content-subtle" />
                  <span>
                    {t("chat.agyAccount.guideNextAccountPrefix")}
                    <code className={CODE_CLS}>agy</code>
                    {" → "}
                    <code className={CODE_CLS}>/logout</code>
                    {t("chat.agyAccount.guideNextAccountSuffix")}
                  </span>
                </li>
              </ul>
            </div>

            {error && (
              <div className="rounded-xl border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">
                {error}
              </div>
            )}
          </div>

          {/* Footer */}
          <div className="flex items-center justify-end gap-2 border-t border-edge/70 bg-surface-muted/30 px-5 py-3">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-edge bg-surface px-3.5 py-1.5 text-xs font-medium text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
            >
              {t("chat.agyAccount.cancel")}
            </button>
            <button
              type="submit"
              disabled={saving || probing || !canCapture || !name.trim()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-1.5 text-xs font-medium text-surface transition-opacity hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {saving && <IconLoader2 size={13} className="animate-spin" />}
              <span>
                {saving ? t("chat.agyAccount.saving") : t("chat.agyAccount.captureAndSwitch")}
              </span>
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body,
  );
}
