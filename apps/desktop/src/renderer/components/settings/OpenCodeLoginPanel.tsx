/**
 * OpenCode (v2) settings panel — the official-login surface.
 *
 * OpenCode has NO third-party endpoint config (by design): credentials live
 * in opencode's own store (SQLite, shared with the user's terminal CLI), and
 * the model list comes from the official server. This panel therefore shows:
 *   - CLI health (installed / version, with an npm install hint when absent);
 *   - connected integrations with per-credential logout;
 *   - the Zen API-key connect form (key from opencode.ai/auth — the
 *     credential lands in opencode's store, not Mcode's);
 *   - a model-list preview (Zen free models appear even without login).
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "@renderer/lib/api.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { Button, Input } from "@renderer/components/ui/index.js";
import { OpenCodeBrandIcon } from "@renderer/lib/opencodeBrandIcon.js";
import { IconRefresh, IconExternalLink, IconLogout } from "@renderer/lib/icons.js";
import type { OpenCodeIntegrationStatus } from "@contracts/ipc";

const ZEN_AUTH_URL = "https://opencode.ai/auth";

/** Zen is the official integration; other key-based integrations the server
 *  reports are selectable too (their keys come from each vendor's console). */
const ZEN_INTEGRATION_ID = "opencode";

export function OpenCodeLoginPanel() {
  const { t } = useI18n();
  const reloadOpencodeAvailableModels = useSessionStore(
    (s) => s.reloadOpencodeAvailableModels,
  );
  const opencodeAvailableModels = useSessionStore((s) => s.opencodeAvailableModels);

  const [installed, setInstalled] = useState<boolean | null>(null);
  const [version, setVersion] = useState<string | undefined>();
  const [integrations, setIntegrations] = useState<OpenCodeIntegrationStatus[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [integrationId, setIntegrationId] = useState<string>(ZEN_INTEGRATION_ID);
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);

  const refresh = useCallback(async () => {
    setLoadError(null);
    try {
      const status = await api.opencode.authStatus();
      setInstalled(status.installed);
      setVersion(status.version);
      setIntegrations(status.integrations);
      setLoadError(status.error ?? null);
      // Refresh the composer's model list in the same pass — login/logout
      // changes what the server reports.
      void reloadOpencodeAvailableModels();
    } catch (err) {
      setInstalled(false);
      setLoadError((err as Error).message);
    }
  }, [reloadOpencodeAvailableModels]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const connected = useMemo(
    () => integrations.filter((i) => i.connected),
    [integrations],
  );
  /** Key-based integrations offered in the connect form (Zen first). */
  const connectable = useMemo(() => {
    const keyBased = integrations.filter((i) =>
      i.methods.some((m) => m.type === "key"),
    );
    return keyBased.sort((a, b) =>
      a.id === ZEN_INTEGRATION_ID ? -1 : b.id === ZEN_INTEGRATION_ID ? 1 : a.name.localeCompare(b.name),
    );
  }, [integrations]);

  const connect = async () => {
    const key = apiKey.trim();
    if (!key) {
      setNotice({ ok: false, text: t("settings.opencode.errKeyRequired") });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const r = await api.opencode.connectKey({ integrationId, key });
      if (r.ok) {
        setApiKey("");
        setNotice({ ok: true, text: t("settings.opencode.connectOk") });
        await refresh();
      } else {
        setNotice({ ok: false, text: r.error ?? t("settings.unknownError") });
      }
    } catch (err) {
      setNotice({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const logout = async (credentialId: string) => {
    setBusy(true);
    setNotice(null);
    try {
      const r = await api.opencode.logout({ credentialId });
      if (!r.ok) setNotice({ ok: false, text: r.error ?? t("settings.unknownError") });
      await refresh();
    } catch (err) {
      setNotice({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col gap-5 overflow-y-auto pb-4">
      {/* CLI health */}
      <section className="rounded-lg border border-edge bg-surface-card p-4">
        <div className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <OpenCodeBrandIcon size={17} className="shrink-0 text-accent" />
            <span className="truncate text-[0.9286em] font-semibold text-content">
              OpenCode{version ? ` · v${version.replace(/^opencode\s+v?/i, "")}` : ""}
            </span>
            {installed === false && (
              <span className="shrink-0 rounded-full bg-danger/15 px-2 py-0.5 text-[0.7143em] font-medium text-danger">
                {t("settings.opencode.notInstalled")}
              </span>
            )}
          </div>
          <Button variant="outline" size="sm" onClick={() => void refresh()} className="shrink-0 gap-1">
            <IconRefresh size={13} />
            {t("settings.opencode.refresh")}
          </Button>
        </div>
        {installed === false && (
          <div className="mt-3 rounded-md border border-edge bg-surface p-2.5 font-mono text-[0.75em] leading-relaxed text-content-muted">
            npm install -g @opencode/cli
          </div>
        )}
        {loadError && (
          <div className="mt-2.5 text-[0.75em] text-warning">{loadError}</div>
        )}
      </section>

      {/* Connected integrations */}
      <section className="space-y-1.5">
        <h3 className="px-0.5 text-[0.8571em] font-semibold text-content">
          {t("settings.opencode.connected")}
        </h3>
        <div className="rounded-lg border border-edge bg-surface-card p-4">
          {connected.length === 0 ? (
            <div className="py-1 text-[0.7857em] leading-relaxed text-content-subtle">
              {t("settings.opencode.noneConnected")}
            </div>
          ) : (
            <div className="space-y-2">
              {connected.map((i) => (
                <div
                  key={i.id}
                  className="flex items-center justify-between gap-3 rounded-md border border-edge bg-surface px-3 py-2"
                >
                  <div className="min-w-0">
                    <div className="truncate text-[0.8571em] font-medium text-content">{i.name}</div>
                    <div className="text-[0.7143em] text-content-subtle">
                      {t("settings.opencode.credentialCount", { n: i.credentialIds.length })}
                    </div>
                  </div>
                  <div className="flex shrink-0 gap-1">
                    {i.credentialIds.map((cid) => (
                      <Button
                        key={cid}
                        variant="danger"
                        size="sm"
                        disabled={busy}
                        onClick={() => void logout(cid)}
                        className="gap-1"
                        title={cid}
                      >
                        <IconLogout size={12} />
                        {t("settings.opencode.logout")}
                      </Button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>

      {/* API-key connect */}
      <section className="space-y-1.5">
        <h3 className="px-0.5 text-[0.8571em] font-semibold text-content">
          {t("settings.opencode.connectTitle")}
        </h3>
        <div className="rounded-lg border border-edge bg-surface-card p-4">
          <p className="mb-3 text-[0.7857em] leading-relaxed text-content-subtle">
            {t("settings.opencode.connectHint")}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {connectable.length > 1 ? (
              <select
                value={integrationId}
                onChange={(e) => setIntegrationId(e.target.value)}
                className="h-8 w-44 rounded-md border border-edge bg-surface px-2.5 text-[0.7857em] text-content outline-none focus:border-accent"
              >
                {connectable.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.name}
                  </option>
                ))}
              </select>
            ) : (
              <span className="text-[0.8571em] font-medium text-content">OpenCode Zen</span>
            )}
            <Input
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder={t("settings.opencode.keyPlaceholder")}
              className="min-w-[220px] flex-1"
              autoComplete="off"
            />
            <Button variant="outline" size="md" onClick={() => window.open(ZEN_AUTH_URL, "_blank", "noopener,noreferrer")} className="gap-1">
              <IconExternalLink size={13} />
              {t("settings.opencode.getKey")}
            </Button>
            <Button variant="primary" size="md" disabled={busy} onClick={() => void connect()}>
              {t("settings.opencode.connect")}
            </Button>
          </div>
          {notice && (
            <div className={`mt-2.5 text-[0.75em] ${notice.ok ? "text-success" : "text-danger"}`}>
              {notice.text}
            </div>
          )}
        </div>
      </section>

      {/* Model preview */}
      <section className="space-y-1.5">
        <div className="flex items-center justify-between px-0.5">
          <h3 className="text-[0.8571em] font-semibold text-content">
            {t("settings.opencode.models")}
          </h3>
          <span className="rounded-full bg-surface-muted px-2 py-0.5 tabular-nums text-[0.7143em] text-content-subtle">
            {opencodeAvailableModels.length}
          </span>
        </div>
        <div className="rounded-lg border border-edge bg-surface-card p-3">
          {opencodeAvailableModels.length === 0 ? (
            <div className="px-1 py-2 text-[0.7857em] text-content-subtle">
              {t("settings.opencode.noModels")}
            </div>
          ) : (
            <div className="max-h-56 divide-y divide-edge/60 overflow-y-auto">
              {opencodeAvailableModels.map((m) => (
                <div key={m.id} className="flex items-center justify-between gap-2 px-1.5 py-1.5">
                  <span className="min-w-0 truncate text-[0.8571em] text-content">{m.label}</span>
                  <span className="flex shrink-0 items-center gap-1.5">
                    {m.free && (
                      <span className="rounded-full bg-success/15 px-2 py-0.5 text-[0.7143em] font-medium text-success">
                        {t("chat.model.free")}
                      </span>
                    )}
                    {m.hint && (
                      <span className="rounded-full bg-accent/15 px-2 py-0.5 text-[0.7143em] font-medium text-accent">
                        {m.hint}
                      </span>
                    )}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
