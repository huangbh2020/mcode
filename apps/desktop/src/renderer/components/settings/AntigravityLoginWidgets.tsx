/**
 * Shared UI widgets for Antigravity (`agy`) Google OAuth sign-in — used by both
 * Settings → 模型配置 → Gemini (`AntigravityAccountsPanel`) and the chat quick
 * sign-in modal (`AntigravityAccountDialog`).
 */
import { useEffect, useState } from "react";
import type { AntigravityLoginState } from "@contracts/ipc";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { Button, Input } from "@renderer/components/ui/index.js";
import {
  IconCheck,
  IconCopy,
  IconExternalLink,
  IconLoader2,
} from "@renderer/lib/icons.js";

export function GoogleColorIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" className="shrink-0">
      <path
        fill="#4285F4"
        d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.17Z"
      />
      <path
        fill="#34A853"
        d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.11-6.72-4.96H1.29v3.14C3.26 21.3 7.31 24 12 24Z"
      />
      <path
        fill="#FBBC05"
        d="M5.28 14.24c-.24-.72-.38-1.49-.38-2.24s.14-1.52.38-2.24V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.99-3.14Z"
      />
      <path
        fill="#EA4335"
        d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.99 3.14c.95-2.85 3.6-4.96 6.72-4.96Z"
      />
    </svg>
  );
}

/** Live waiting card rendered while `agy acp --login` is running. */
export function GoogleOAuthWaitingCard({
  loginState,
  onCancel,
  onSubmitCode,
}: {
  loginState: AntigravityLoginState;
  onCancel: () => void;
  onSubmitCode?: (codeOrUrl: string) => Promise<{ ok: boolean; error?: string }>;
}) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const [codeDraft, setCodeDraft] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  useEffect(() => {
    setCodeDraft("");
    setSubmitError(null);
    setSubmitting(false);
  }, [loginState.authUrl]);

  const title =
    loginState.phase === "starting"
      ? t("settings.gemini.startingLogin")
      : loginState.phase === "completing"
        ? t("settings.gemini.completingLogin")
        : t("settings.gemini.waitingAuthTitle");

  const copyUrl = async () => {
    if (!loginState.authUrl) return;
    try {
      await navigator.clipboard.writeText(loginState.authUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard failures in restricted environments.
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onSubmitCode || submitting) return;
    const trimmed = codeDraft.trim();
    if (!trimmed) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const res = await onSubmitCode(trimmed);
      if (!res.ok) {
        setSubmitError(res.error ?? "授权码校验失败，请检查后重试。");
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-3 rounded-xl border border-accent/40 bg-surface-muted/40 p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2.5">
          <IconLoader2 size={16} className="mt-0.5 shrink-0 animate-spin text-accent" />
          <div className="min-w-0">
            <div className="text-[0.8571em] font-semibold text-content">{title}</div>
            {loginState.phase === "waiting_auth" && (
              <p className="mt-0.5 text-[0.7857em] leading-relaxed text-content-subtle">
                {t("settings.gemini.waitingAuthDesc")}
              </p>
            )}
          </div>
        </div>
        {loginState.phase !== "completing" && (
          <Button type="button" variant="outline" size="sm" onClick={onCancel} className="shrink-0">
            {t("settings.gemini.cancelLogin")}
          </Button>
        )}
      </div>

      {loginState.phase === "waiting_auth" && loginState.authUrl && onSubmitCode && (
        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-1.5">
          <div className="flex items-center gap-2">
            <Input
              type="text"
              autoFocus
              autoComplete="off"
              spellCheck={false}
              maxLength={16_384}
              value={codeDraft}
              disabled={submitting}
              onChange={(e) => {
                setCodeDraft(e.target.value);
                if (submitError) setSubmitError(null);
              }}
              placeholder={t("settings.gemini.pasteCodePlaceholder")}
              className="flex-1 font-mono text-[0.7857em]"
            />
            <Button
              type="submit"
              variant="primary"
              size="sm"
              disabled={submitting || !codeDraft.trim()}
              className="shrink-0 gap-1.5"
            >
              {submitting && <IconLoader2 size={12} className="animate-spin" />}
              <span>{t("settings.gemini.submitCodeBtn")}</span>
            </Button>
          </div>
          {submitError && (
            <p role="alert" className="text-[0.75em] text-danger">
              {submitError}
            </p>
          )}
        </form>
      )}

      {loginState.phase === "waiting_auth" && loginState.authUrl && (
        <div className="space-y-1.5">
          <div className="text-[0.7143em] text-content-subtle">
            {t("settings.gemini.copyUrlHint")}
          </div>
          <div className="flex items-center gap-1.5 rounded-lg border border-edge bg-surface px-2.5 py-1.5">
            <span className="min-w-0 flex-1 truncate font-mono text-[0.75em] text-content-muted">
              {loginState.authUrl}
            </span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void copyUrl()}
              className="shrink-0 gap-1"
            >
              {copied ? <IconCheck size={12} className="text-success" /> : <IconCopy size={12} />}
              <span>{copied ? t("settings.gemini.copiedUrl") : t("settings.gemini.copyUrl")}</span>
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => window.open(loginState.authUrl, "_blank", "noopener,noreferrer")}
              className="shrink-0 gap-1"
            >
              <IconExternalLink size={12} />
              <span>{t("settings.gemini.openUrl")}</span>
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
