/**
 * Modal dialog for signing in with Google directly inside Mcode (`agy acp --login`)
 * and saving the account into an isolated, switchable Antigravity profile.
 *
 * Also preserves a collapsible fallback to import an already-signed-in host
 * `agy` credential for users who logged in via an external terminal.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { AntigravityGoogleLoginProbeResult } from "@contracts/ipc";
import { cn } from "@renderer/lib/cn.js";
import { api } from "@renderer/lib/api.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import {
  IconAlertCircle,
  IconChevronDown,
  IconChevronRight,
  IconLoader2,
  IconRefresh,
  IconSettings,
  IconShieldCheck,
  IconX,
} from "@renderer/lib/icons.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { useSuppressBrowserView } from "@renderer/hooks/useSuppressBrowserView.js";
import { useAntigravityGoogleLogin } from "@renderer/hooks/useAntigravityGoogleLogin.js";
import {
  GoogleColorIcon,
  GoogleOAuthWaitingCard,
} from "@renderer/components/settings/AntigravityLoginWidgets.js";

export function AntigravityAccountDialog({
  open,
  sessionId,
  onAccountSelected,
  onClose,
}: {
  open: boolean;
  sessionId?: string;
  /** Optional controlled callback (e.g. scheduled task editor) — when set,
   *  newly captured accounts report here instead of mutating a chat session. */
  onAccountSelected?: (accountId: string) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const reloadAntigravityAccounts = useSessionStore((s) => s.reloadAntigravityAccounts);
  const selectAntigravityAccount = useSessionStore((s) => s.selectAntigravityAccount);
  const setSettingsOpen = useSessionStore((s) => s.setSettingsOpen);

  const [name, setName] = useState("");
  const [savingLegacy, setSavingLegacy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [legacyOpen, setLegacyOpen] = useState(false);
  const [probing, setProbing] = useState(false);
  const [probe, setProbe] = useState<AntigravityGoogleLoginProbeResult | null>(null);
  const mountedRef = useRef(true);

  useSuppressBrowserView(open);

  const {
    loginState,
    starting,
    startLogin,
    submitCode,
    cancelLogin,
    resetLoginState,
  } = useAntigravityGoogleLogin({
    enabled: open,
    sessionId,
    onSucceeded: (account) => {
      if (!mountedRef.current) return;
      if (onAccountSelected) onAccountSelected(account.id);
      setName("");
      setError(null);
      onClose();
    },
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const runProbe = useCallback(async () => {
    setProbing(true);
    try {
      const res = await api.antigravity.probeGoogleLogin();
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
    setSavingLegacy(false);
    setLegacyOpen(false);
    setProbe(null);
    if (!loginState.active) resetLoginState();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose, loginState.active, resetLoginState]);

  if (!open) return null;

  const handleLegacyCapture = async () => {
    if (savingLegacy) return;
    const fallbackName =
      name.trim() ||
      (probe?.hint?.includes("@") ? probe.hint.split("@")[0] : "") ||
      "";
    if (!fallbackName) {
      setError(t("settings.gemini.legacyImportNeedName"));
      return;
    }
    setError(null);
    setSavingLegacy(true);
    try {
      const res = await api.antigravity.captureGoogleAccount({ name: fallbackName });
      if (!res.ok || !res.account) {
        setError(res.error ?? t("chat.agyAccount.captureFailed"));
        return;
      }
      await reloadAntigravityAccounts();
      if (onAccountSelected) onAccountSelected(res.account.id);
      else await selectAntigravityAccount(res.account.id, sessionId);
      setName("");
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) setSavingLegacy(false);
    }
  };

  const displayError =
    error ?? (loginState.phase === "error" ? loginState.error ?? null : null);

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
                {t("chat.agyAccount.inAppDialogTitle")}
              </h3>
              <p className="mt-0.5 text-xs text-content-subtle">
                {t("chat.agyAccount.inAppDialogSubtitle")}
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

        <div className="space-y-4 px-5 py-4">
          {loginState.active ? (
            <GoogleOAuthWaitingCard
              loginState={loginState}
              onCancel={() => void cancelLogin()}
              onSubmitCode={submitCode}
            />
          ) : (
            <>
              <p className="text-xs leading-relaxed text-content-muted">
                {t("chat.agyAccount.inAppGuide")}
              </p>

              <div>
                <label className="mb-1.5 block text-xs font-medium text-content">
                  {t("chat.agyAccount.nameOptionalLabel")}
                </label>
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={t("chat.agyAccount.nameOptionalPlaceholder")}
                  className="w-full rounded-xl border border-edge bg-surface-muted/50 px-3 py-2 text-xs text-content outline-none transition-colors placeholder:text-content-subtle/70 focus:border-accent focus:bg-surface"
                  autoFocus
                />
              </div>

              <button
                type="button"
                disabled={starting}
                onClick={() => {
                  setError(null);
                  void startLogin({
                    ...(name.trim() ? { name: name.trim() } : {}),
                  });
                }}
                className="flex w-full items-center justify-center gap-2 rounded-xl border border-input-edge bg-surface px-4 py-2.5 text-xs font-semibold text-content shadow-sm transition-colors hover:border-accent hover:bg-surface-hover/50 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {starting ? (
                  <IconLoader2 size={15} className="animate-spin text-accent" />
                ) : (
                  <GoogleColorIcon size={16} />
                )}
                <span>{t("settings.gemini.signInGoogleBtn")}</span>
              </button>

              {/* Collapsible fallback: capture already signed-in host credential */}
              <div className="rounded-xl border border-edge/70 bg-surface-muted/35 px-3.5 py-2.5">
                <button
                  type="button"
                  onClick={() => {
                    const next = !legacyOpen;
                    setLegacyOpen(next);
                    if (next && !probe) void runProbe();
                  }}
                  className="flex w-full items-center justify-between text-[11.5px] font-medium text-content-muted hover:text-content"
                >
                  <span>{t("chat.agyAccount.legacyFoldTitle")}</span>
                  {legacyOpen ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
                </button>
                {legacyOpen && (
                  <div className="mt-2.5 space-y-2 border-t border-edge/60 pt-2.5 text-[11px]">
                    {probing && !probe ? (
                      <div className="flex items-center gap-1.5 text-content-muted">
                        <IconLoader2 size={12} className="animate-spin text-accent" />
                        <span>{t("chat.agyAccount.probing")}</span>
                      </div>
                    ) : probe?.ok && probe.found ? (
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate font-mono text-content">
                          {probe.hint ?? t("chat.agyAccount.probeFallbackHint")}
                        </span>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => void runProbe()}
                            disabled={probing}
                            className="rounded p-1 text-content-subtle hover:bg-surface-hover hover:text-content"
                            title={t("chat.agyAccount.reprobe")}
                          >
                            <IconRefresh size={12} className={cn(probing && "animate-spin")} />
                          </button>
                          <button
                            type="button"
                            disabled={savingLegacy}
                            onClick={() => void handleLegacyCapture()}
                            className="rounded-md bg-accent px-2.5 py-1 text-[11px] font-medium text-surface hover:brightness-110 disabled:opacity-50"
                          >
                            {savingLegacy
                              ? t("chat.agyAccount.saving")
                              : t("settings.gemini.legacyImportBtn")}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="flex items-center justify-between gap-2 text-content-muted">
                        <span className="flex items-center gap-1.5">
                          <IconAlertCircle size={13} className="shrink-0 text-warning" />
                          <span>{probe?.error ?? t("chat.agyAccount.probeNotFound")}</span>
                        </span>
                        <button
                          type="button"
                          onClick={() => void runProbe()}
                          disabled={probing}
                          className="shrink-0 rounded border border-edge bg-surface px-2 py-0.5 text-[11px] hover:bg-surface-hover"
                        >
                          {t("chat.agyAccount.reprobe")}
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </>
          )}

          {displayError && (
            <div className="rounded-xl border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">
              {displayError}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-2 border-t border-edge/70 bg-surface-muted/30 px-5 py-3">
          <button
            type="button"
            onClick={() => {
              onClose();
              setSettingsOpen(true, "custom-models:gemini");
            }}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-accent hover:underline"
          >
            <IconSettings size={13} />
            <span>{t("chat.agyAccount.manageInSettings")}</span>
          </button>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-edge bg-surface px-3.5 py-1.5 text-xs font-medium text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
          >
            {t("chat.agyAccount.cancel")}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
