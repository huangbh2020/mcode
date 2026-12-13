/**
 * Gemini (Antigravity / `agy`) multi-account & auth management tab inside
 * Settings → 模型配置 (`CustomModelsPanel`).
 *
 * Unifies all Antigravity auth methods under one Orca-inspired surface:
 *   - Google OAuth (`oauth-personal`): in-app one-click sign-in via `agy acp --login`
 *     plus optional legacy capture from an existing host login;
 *   - Gemini API Key (`gemini-api-key`): key + optional custom Base URL;
 *   - Vertex AI (`agent-platform`): GCP Project ID + Location;
 *   - Host Default (`default`): read-only fallback sharing `~/.gemini`.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  AntigravityAccountPublic,
  AntigravityAuthMethod,
  AntigravityCliStatus,
  AntigravityGoogleLoginProbeResult,
  AntigravityUsageBucket,
} from "@contracts/ipc";
import { cn } from "@renderer/lib/cn.js";
import { api } from "@renderer/lib/api.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { useAntigravityUsageStore } from "@renderer/stores/antigravityUsageStore.js";
import { useAntigravityGoogleLogin } from "@renderer/hooks/useAntigravityGoogleLogin.js";
import { Button, ConfirmDialog, Input } from "@renderer/components/ui/index.js";
import {
  IconAlertCircle,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconEye,
  IconEyeOff,
  IconKey,
  IconLoader2,
  IconPencil,
  IconPlus,
  IconRefresh,
  IconShieldCheck,
  IconTrash,
  IconUser,
} from "@renderer/lib/icons.js";
import { GoogleColorIcon, GoogleOAuthWaitingCard } from "./AntigravityLoginWidgets.js";

type NewAuthMethod = "oauth-personal" | "gemini-api-key" | "agent-platform";
type DetailSelection = string | "new";

const AVATAR_PALETTE = [
  "#0284c7",
  "#7c3aed",
  "#059669",
  "#d97706",
  "#e11d48",
];

function avatarColor(seed: string): string {
  let sum = 0;
  for (let i = 0; i < seed.length; i += 1) sum += seed.charCodeAt(i);
  return AVATAR_PALETTE[sum % AVATAR_PALETTE.length]!;
}

function formatResetCountdown(resetsAt: number | null, locale: string): string | null {
  if (resetsAt == null) return null;
  const diffMs = resetsAt - Date.now();
  if (diffMs <= 60_000) return "";
  const totalMinutes = Math.floor(diffMs / 60_000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const mins = totalMinutes % 60;
  if (locale === "zh") {
    if (days > 0) return hours > 0 ? `${days}天${hours}小时` : `${days}天`;
    if (hours > 0) return mins > 0 ? `${hours}小时${mins}分` : `${hours}小时`;
    return `${mins}分钟`;
  }
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return `${mins}m`;
}

function quotaFillClass(pct: number): string {
  if (pct < 10) return "bg-danger";
  if (pct <= 30) return "bg-warning";
  return "bg-emerald-500";
}

function formatCreatedAt(ts: number, locale: string): string {
  if (!ts) return "—";
  try {
    return new Intl.DateTimeFormat(locale === "zh" ? "zh-CN" : "en-US", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(ts));
  } catch {
    return String(ts);
  }
}

export function AntigravityAccountsPanel({
  externalTriggerAddSeq,
}: {
  /** Bumped by parent tab-bar quick button to jump straight to the new-account Google flow. */
  externalTriggerAddSeq?: number;
}) {
  const { t, locale } = useI18n();
  const accounts = useSessionStore((s) => s.antigravityAccounts);
  const activeAccountId = useSessionStore((s) => s.antigravityActiveAccountId);
  const reloadAccounts = useSessionStore((s) => s.reloadAntigravityAccounts);
  const selectAccount = useSessionStore((s) => s.selectAntigravityAccount);
  const deleteAccount = useSessionStore((s) => s.deleteAntigravityAccount);
  const usage = useAntigravityUsageStore((s) => s.usage);
  const usageLoading = useAntigravityUsageStore((s) => s.loading);
  const refreshUsage = useAntigravityUsageStore((s) => s.refresh);

  const [selection, setSelection] = useState<DetailSelection>(
    () => activeAccountId || "default",
  );
  const [cliStatus, setCliStatus] = useState<AntigravityCliStatus | null>(null);
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<AntigravityAccountPublic | null>(null);

  // Add-account state
  const [newMethod, setNewMethod] = useState<NewAuthMethod>("oauth-personal");
  const [newName, setNewName] = useState("");
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [showApiKey, setShowApiKey] = useState(false);
  const [baseUrlInput, setBaseUrlInput] = useState("");
  const [gcpProjectInput, setGcpProjectInput] = useState("");
  const [gcpLocationInput, setGcpLocationInput] = useState("global");
  const [savingForm, setSavingForm] = useState(false);

  // Legacy local-probe fallback inside Google method
  const [legacyOpen, setLegacyOpen] = useState(false);
  const [probingLegacy, setProbingLegacy] = useState(false);
  const [legacyProbe, setLegacyProbe] = useState<AntigravityGoogleLoginProbeResult | null>(null);

  // Rename / edit existing account state
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");
  const [editingConfig, setEditingConfig] = useState(false);
  const [editName, setEditName] = useState("");
  const [editApiKey, setEditApiKey] = useState("");
  const [editShowApiKey, setEditShowApiKey] = useState(false);
  const [editBaseUrl, setEditBaseUrl] = useState("");
  const [editGcpProject, setEditGcpProject] = useState("");
  const [editGcpLocation, setEditGcpLocation] = useState("global");

  const {
    loginState,
    starting: startingOAuth,
    startLogin,
    submitCode,
    cancelLogin,
    resetLoginState,
  } = useAntigravityGoogleLogin({
    onSucceeded: (acc) => {
      setSelection(acc.id);
      setNewName("");
      setActionError(null);
    },
  });

  useEffect(() => {
    void reloadAccounts();
    void api.antigravity
      .cliStatus()
      .then(setCliStatus)
      .catch(() => {});
  }, [reloadAccounts]);

  // If the selected account was deleted, fall back to activeAccountId.
  useEffect(() => {
    if (selection === "new") return;
    if (!accounts.some((a) => a.id === selection)) {
      setSelection(activeAccountId || "default");
    }
  }, [accounts, activeAccountId, selection]);

  // Fetch quota once when inspecting the active OAuth/default account.
  useEffect(() => {
    if (selection === "new") return;
    const acc = accounts.find((a) => a.id === selection);
    if (!acc || acc.id !== activeAccountId) return;
    if (acc.method === "gemini-api-key" || acc.method === "agent-platform") return;
    if (!usage && !usageLoading) {
      void refreshUsage();
    }
  }, [selection, activeAccountId, accounts, usage, usageLoading, refreshUsage]);

  const startNew = useCallback(
    (method: NewAuthMethod = "oauth-personal") => {
      setSelection("new");
      setNewMethod(method);
      setNewName("");
      setApiKeyInput("");
      setShowApiKey(false);
      setBaseUrlInput("");
      setGcpProjectInput("");
      setGcpLocationInput("global");
      setActionError(null);
      setRenaming(false);
      setEditingConfig(false);
      setLegacyOpen(false);
      setLegacyProbe(null);
      if (!loginState.active) resetLoginState();
    },
    [loginState.active, resetLoginState],
  );

  useEffect(() => {
    if (externalTriggerAddSeq && externalTriggerAddSeq > 0) {
      startNew("oauth-personal");
    }
  }, [externalTriggerAddSeq, startNew]);

  const selectedAccount = useMemo(
    () => (selection === "new" ? null : accounts.find((a) => a.id === selection) ?? accounts[0] ?? null),
    [selection, accounts],
  );

  const methodBadge = (method: AntigravityAuthMethod): string => {
    switch (method) {
      case "default":
        return t("chat.agyAccount.methodDefault");
      case "oauth-personal":
        return t("chat.agyAccount.methodGoogle");
      case "gemini-api-key":
        return t("chat.agyAccount.methodApiKey");
      case "agent-platform":
        return t("chat.agyAccount.methodGcp");
    }
  };

  const methodLongDesc = (method: AntigravityAuthMethod): string => {
    switch (method) {
      case "default":
        return t("settings.gemini.methodDescDefault");
      case "oauth-personal":
        return t("settings.gemini.methodDescGoogle");
      case "gemini-api-key":
        return t("settings.gemini.methodDescApiKey");
      case "agent-platform":
        return t("settings.gemini.methodDescGcp");
    }
  };

  const handleSelectItem = (id: string) => {
    setSelection(id);
    setActionError(null);
    setRenaming(false);
    setEditingConfig(false);
  };

  const handleActivate = async (accountId: string) => {
    if (switchingId) return;
    setActionError(null);
    setSwitchingId(accountId);
    try {
      const res = await selectAccount(accountId);
      if (!res.ok) setActionError(res.error ?? t("settings.unknownError"));
    } finally {
      setSwitchingId(null);
    }
  };

  const handleConfirmDelete = async () => {
    if (!pendingDelete) return;
    const id = pendingDelete.id;
    setPendingDelete(null);
    setActionError(null);
    const res = await deleteAccount(id);
    if (!res.ok) {
      setActionError(res.error ?? t("settings.unknownError"));
      return;
    }
    if (selection === id) {
      setSelection(useSessionStore.getState().antigravityActiveAccountId || "default");
    }
  };

  const runLegacyProbe = async () => {
    setProbingLegacy(true);
    try {
      const res = await api.antigravity.probeGoogleLogin();
      setLegacyProbe(res);
    } catch (err) {
      setLegacyProbe({
        ok: false,
        found: false,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setProbingLegacy(false);
    }
  };

  const handleLegacyImport = async () => {
    const trimmed = newName.trim();
    const fallbackName =
      trimmed ||
      (legacyProbe?.hint?.includes("@") ? legacyProbe.hint.split("@")[0] : "") ||
      "";
    if (!fallbackName) {
      setActionError(t("settings.gemini.legacyImportNeedName"));
      return;
    }
    setSavingForm(true);
    setActionError(null);
    try {
      const res = await api.antigravity.captureGoogleAccount({ name: fallbackName });
      if (!res.ok || !res.account) {
        setActionError(res.error ?? t("chat.agyAccount.captureFailed"));
        return;
      }
      await reloadAccounts();
      await selectAccount(res.account.id);
      setSelection(res.account.id);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingForm(false);
    }
  };

  const handleSaveNewNonOAuth = async (e: React.FormEvent) => {
    e.preventDefault();
    if (newMethod === "oauth-personal") return;
    setActionError(null);
    setSavingForm(true);
    try {
      const res = await api.antigravity.saveAccount(
        newMethod === "gemini-api-key"
          ? {
              name: newName.trim(),
              method: "gemini-api-key",
              apiKey: apiKeyInput.trim(),
              ...(baseUrlInput.trim() ? { baseUrl: baseUrlInput.trim() } : {}),
            }
          : {
              name: newName.trim(),
              method: "agent-platform",
              gcpProject: gcpProjectInput.trim(),
              gcpLocation: gcpLocationInput.trim() || "global",
            },
      );
      if (!res.ok || !res.account) {
        setActionError(res.error ?? t("settings.unknownError"));
        return;
      }
      await reloadAccounts();
      await selectAccount(res.account.id);
      setSelection(res.account.id);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingForm(false);
    }
  };

  const beginEditConfig = (acc: AntigravityAccountPublic) => {
    setActionError(null);
    setRenaming(false);
    setEditingConfig(true);
    setEditName(acc.name);
    setEditApiKey("");
    setEditShowApiKey(false);
    setEditBaseUrl(acc.baseUrl ?? "");
    setEditGcpProject(acc.gcpProject ?? "");
    setEditGcpLocation(acc.gcpLocation ?? "global");
  };

  const revealExistingApiKey = async (accountId: string) => {
    if (editShowApiKey) {
      setEditShowApiKey(false);
      return;
    }
    if (!editApiKey) {
      const res = await api.antigravity.getApiKey({ accountId }).catch(() => ({ apiKey: null }));
      if (res.apiKey) setEditApiKey(res.apiKey);
    }
    setEditShowApiKey(true);
  };

  const handleSaveEditConfig = async (e: React.FormEvent, acc: AntigravityAccountPublic) => {
    e.preventDefault();
    if (acc.method !== "gemini-api-key" && acc.method !== "agent-platform") return;
    setActionError(null);
    setSavingForm(true);
    try {
      const res = await api.antigravity.saveAccount(
        acc.method === "gemini-api-key"
          ? {
              id: acc.id,
              name: editName.trim(),
              method: "gemini-api-key",
              ...(editApiKey.trim() ? { apiKey: editApiKey.trim() } : {}),
              baseUrl: editBaseUrl.trim(),
            }
          : {
              id: acc.id,
              name: editName.trim(),
              method: "agent-platform",
              gcpProject: editGcpProject.trim(),
              gcpLocation: editGcpLocation.trim() || "global",
            },
      );
      if (!res.ok) {
        setActionError(res.error ?? t("settings.unknownError"));
        return;
      }
      await reloadAccounts();
      if (acc.id === activeAccountId) {
        void useSessionStore.getState().reloadAntigravityAvailableModels(true);
      }
      setEditingConfig(false);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingForm(false);
    }
  };

  const handleSaveRename = async (acc: AntigravityAccountPublic) => {
    const trimmed = renameDraft.trim();
    if (!trimmed) return;
    setActionError(null);
    const res = await api.antigravity.renameAccount({ accountId: acc.id, name: trimmed });
    if (!res.ok) {
      setActionError(res.error ?? t("settings.unknownError"));
      return;
    }
    await reloadAccounts();
    setRenaming(false);
  };

  const cliBlocked = cliStatus !== null && !cliStatus.usable;
  const isOAuthBusyForNew =
    loginState.active && !loginState.reauthAccountId;

  return (
    <>
      <div className="grid min-h-0 flex-1 grid-cols-[260px_1fr] gap-4">
        {/* ───────── Left: account list ───────── */}
        <aside className="flex min-h-0 flex-col overflow-hidden rounded-lg border border-edge bg-surface-card">
          <div className="flex items-center justify-between border-b border-edge bg-surface-card-header/60 px-3 py-2 text-[0.7143em] font-semibold uppercase tracking-wider text-content-subtle">
            <span>{t("settings.gemini.accountsHeader")}</span>
            <span className="tabular-nums">{accounts.length}</span>
          </div>
          <nav className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2">
            {accounts.map((acc) => {
              const selected = selection === acc.id;
              const isActive = acc.id === activeAccountId;
              const displayName =
                acc.method === "default" ? t("chat.agyAccount.defaultName") : acc.name;
              return (
                <button
                  key={acc.id}
                  type="button"
                  onClick={() => handleSelectItem(acc.id)}
                  className={cn(
                    "relative flex w-full items-center gap-2.5 rounded-lg border px-3 py-2.5 text-left transition-colors",
                    selected
                      ? "border-accent/40 bg-surface"
                      : "border-transparent hover:bg-surface-hover/60",
                  )}
                >
                  {selected && (
                    <span className="absolute bottom-2 left-0 top-2 w-0.5 rounded-full bg-accent" />
                  )}
                  <span
                    className="relative flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[11px] font-bold text-white"
                    style={{ background: avatarColor(acc.id) }}
                    aria-hidden
                  >
                    {acc.method === "default" ? (
                      <IconUser size={13} />
                    ) : (
                      displayName.slice(0, 1).toUpperCase()
                    )}
                    {isActive && (
                      <span className="absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border-2 border-surface bg-success" />
                    )}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5">
                      <span className="truncate text-[0.8571em] font-semibold text-content">
                        {displayName}
                      </span>
                      <span
                        className={cn(
                          "shrink-0 rounded px-1 py-0.25 text-[10px]",
                          acc.method === "oauth-personal"
                            ? "bg-accent/12 text-accent-strong"
                            : "bg-surface-muted text-content-subtle",
                        )}
                      >
                        {methodBadge(acc.method)}
                      </span>
                    </span>
                    {acc.hint && (
                      <span className="mt-0.5 block truncate text-[0.7143em] text-content-subtle">
                        {acc.hint}
                      </span>
                    )}
                  </span>
                </button>
              );
            })}
            {selection === "new" && (
              <div className="relative block w-full rounded-lg border border-dashed border-accent/60 bg-accent/5 px-3 py-2.5 text-left text-[0.8571em] font-medium text-accent">
                <span className="absolute bottom-2 left-0 top-2 w-0.5 rounded-full bg-accent" />
                {t("settings.gemini.newAccountTitle")}
              </div>
            )}
          </nav>
          <div className="border-t border-edge p-2.5">
            <Button
              type="button"
              variant="primary"
              size="md"
              onClick={() => startNew("oauth-personal")}
              disabled={selection === "new"}
              className="w-full justify-center gap-1.5"
            >
              <IconPlus size={14} />
              {t("settings.gemini.addAccount")}
            </Button>
          </div>
        </aside>

        {/* ───────── Right: detail or add-account workbench ───────── */}
        <div className="flex min-h-0 flex-col overflow-hidden rounded-lg border border-edge bg-surface-card">
          {selection === "new" ? (
            <div className="flex min-h-0 flex-1 flex-col">
              <div className="flex shrink-0 items-center justify-between gap-3 border-b border-edge bg-surface-card-header px-4 py-2.5">
                <div className="flex min-w-0 items-center gap-2">
                  <IconPlus size={15} className="shrink-0 text-accent" />
                  <h3 className="truncate text-[0.9286em] font-semibold text-content">
                    {t("settings.gemini.newAccountTitle")}
                  </h3>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => handleSelectItem(activeAccountId || "default")}
                >
                  {t("settings.gemini.backToList")}
                </Button>
              </div>

              <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
                {cliBlocked && (
                  <div className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2.5 text-[0.7857em] text-warning">
                    <IconAlertCircle size={15} className="mt-0.5 shrink-0" />
                    <span>{t("settings.gemini.cliNotReady")}</span>
                  </div>
                )}

                {/* Step 1: Method selector cards */}
                <section className="space-y-1.5">
                  <h4 className="px-0.5 text-[0.8571em] font-semibold text-content">
                    {t("settings.gemini.stepMethod")}
                  </h4>
                  <div className="grid grid-cols-3 gap-2.5">
                    <button
                      type="button"
                      onClick={() => {
                        setNewMethod("oauth-personal");
                        setActionError(null);
                      }}
                      className={cn(
                        "flex flex-col items-start gap-1.5 rounded-lg border p-3 text-left transition-colors",
                        newMethod === "oauth-personal"
                          ? "border-accent bg-accent/[0.06]"
                          : "border-edge bg-surface hover:bg-surface-hover/40",
                      )}
                    >
                      <div className="flex w-full items-center justify-between gap-2">
                        <GoogleColorIcon size={17} />
                        <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-600 dark:text-emerald-400">
                          {t("settings.gemini.methodGoogleBadge")}
                        </span>
                      </div>
                      <div className="text-[0.8571em] font-semibold text-content">
                        {t("settings.gemini.methodGoogleTitle")}
                      </div>
                      <p className="text-[0.7143em] leading-relaxed text-content-subtle">
                        {t("settings.gemini.methodGoogleDesc")}
                      </p>
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setNewMethod("gemini-api-key");
                        setActionError(null);
                      }}
                      className={cn(
                        "flex flex-col items-start gap-1.5 rounded-lg border p-3 text-left transition-colors",
                        newMethod === "gemini-api-key"
                          ? "border-accent bg-accent/[0.06]"
                          : "border-edge bg-surface hover:bg-surface-hover/40",
                      )}
                    >
                      <IconKey size={17} className="text-accent" />
                      <div className="text-[0.8571em] font-semibold text-content">
                        {t("settings.gemini.methodApiKeyTitle")}
                      </div>
                      <p className="text-[0.7143em] leading-relaxed text-content-subtle">
                        {t("settings.gemini.methodApiKeyDesc")}
                      </p>
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setNewMethod("agent-platform");
                        setActionError(null);
                      }}
                      className={cn(
                        "flex flex-col items-start gap-1.5 rounded-lg border p-3 text-left transition-colors",
                        newMethod === "agent-platform"
                          ? "border-accent bg-accent/[0.06]"
                          : "border-edge bg-surface hover:bg-surface-hover/40",
                      )}
                    >
                      <IconShieldCheck size={17} className="text-info" />
                      <div className="text-[0.8571em] font-semibold text-content">
                        {t("settings.gemini.methodGcpTitle")}
                      </div>
                      <p className="text-[0.7143em] leading-relaxed text-content-subtle">
                        {t("settings.gemini.methodGcpDesc")}
                      </p>
                    </button>
                  </div>
                </section>

                {/* Step 2: Method body */}
                <section className="space-y-2">
                  <h4 className="px-0.5 text-[0.8571em] font-semibold text-content">
                    {t("settings.gemini.stepConfig")}
                  </h4>

                  {newMethod === "oauth-personal" && (
                    <div className="space-y-3">
                      {isOAuthBusyForNew ? (
                        <GoogleOAuthWaitingCard
                          loginState={loginState}
                          onCancel={() => void cancelLogin()}
                          onSubmitCode={submitCode}
                        />
                      ) : (
                        <div className="space-y-3.5 rounded-xl border border-accent/35 bg-surface p-4">
                          <div>
                            <div className="text-[0.9286em] font-semibold text-content">
                              {t("settings.gemini.inAppTitle")}
                            </div>
                            <p className="mt-1 text-[0.7857em] leading-relaxed text-content-muted">
                              {t("settings.gemini.inAppDesc")}
                            </p>
                          </div>

                          {loginState.phase === "error" && !loginState.reauthAccountId && loginState.error && (
                            <div className="rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-[0.7857em] text-danger">
                              {loginState.error}
                            </div>
                          )}

                          <div className="flex flex-wrap items-end gap-2.5">
                            <label className="min-w-[220px] flex-1">
                              <span className="mb-1 block text-[0.75em] font-medium text-content-muted">
                                {t("settings.gemini.nameOptionalLabel")}
                              </span>
                              <Input
                                value={newName}
                                onChange={(e) => setNewName(e.target.value)}
                                placeholder={t("settings.gemini.nameOptionalPlaceholder")}
                              />
                            </label>
                            <Button
                              type="button"
                              variant="outline"
                              size="md"
                              disabled={startingOAuth || cliBlocked}
                              onClick={() =>
                                void startLogin({
                                  ...(newName.trim() ? { name: newName.trim() } : {}),
                                })
                              }
                              className="h-[34px] gap-2 border-input-edge bg-surface px-4 text-content shadow-sm hover:border-accent"
                            >
                              {startingOAuth ? (
                                <IconLoader2 size={15} className="animate-spin text-accent" />
                              ) : (
                                <GoogleColorIcon size={16} />
                              )}
                              <span>{t("settings.gemini.signInGoogleBtn")}</span>
                            </Button>
                          </div>
                        </div>
                      )}

                      {/* Collapsible legacy host capture */}
                      <div className="rounded-lg border border-edge bg-surface px-3.5 py-2.5">
                        <button
                          type="button"
                          onClick={() => {
                            const next = !legacyOpen;
                            setLegacyOpen(next);
                            if (next && !legacyProbe) void runLegacyProbe();
                          }}
                          className="flex w-full items-center justify-between text-[0.7857em] font-medium text-content-muted hover:text-content"
                        >
                          <span>{t("settings.gemini.legacyImportToggle")}</span>
                          {legacyOpen ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
                        </button>
                        {legacyOpen && (
                          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-edge/60 pt-2.5 text-[0.7857em]">
                            <div className="min-w-0 flex-1 text-content-subtle">
                              {probingLegacy ? (
                                <span className="inline-flex items-center gap-1.5">
                                  <IconLoader2 size={12} className="animate-spin" />
                                  {t("chat.agyAccount.probing")}
                                </span>
                              ) : legacyProbe?.found ? (
                                <span className="font-mono text-content">
                                  {legacyProbe.hint ?? t("chat.agyAccount.probeFallbackHint")}
                                </span>
                              ) : (
                                <span>{legacyProbe?.error ?? t("chat.agyAccount.probeNotFound")}</span>
                              )}
                            </div>
                            <div className="flex shrink-0 items-center gap-1.5">
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                onClick={() => void runLegacyProbe()}
                                disabled={probingLegacy}
                              >
                                <IconRefresh size={12} className={cn(probingLegacy && "animate-spin")} />
                              </Button>
                              {legacyProbe?.found && (
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  disabled={savingForm}
                                  onClick={() => void handleLegacyImport()}
                                >
                                  {t("settings.gemini.legacyImportBtn")}
                                </Button>
                              )}
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                  )}

                  {newMethod === "gemini-api-key" && (
                    <form
                      onSubmit={(e) => void handleSaveNewNonOAuth(e)}
                      className="space-y-3 rounded-lg border border-edge bg-surface p-4"
                    >
                      <label className="block">
                        <span className="mb-1 block text-[0.7857em] font-medium text-content-muted">
                          {t("settings.gemini.apiKeyNameLabel")}
                        </span>
                        <Input
                          value={newName}
                          onChange={(e) => setNewName(e.target.value)}
                          placeholder={t("settings.gemini.apiKeyNamePlaceholder")}
                          required
                        />
                      </label>
                      <label className="block">
                        <span className="mb-1 block text-[0.7857em] font-medium text-content-muted">
                          {t("settings.gemini.apiKeyLabel")}
                        </span>
                        <div className="relative">
                          <Input
                            type={showApiKey ? "text" : "password"}
                            value={apiKeyInput}
                            onChange={(e) => setApiKeyInput(e.target.value)}
                            placeholder={t("settings.gemini.apiKeyPlaceholderNew")}
                            className="pr-8 font-mono"
                            autoComplete="off"
                            required
                          />
                          <button
                            type="button"
                            onClick={() => setShowApiKey((v) => !v)}
                            className="absolute right-2 top-1/2 -translate-y-1/2 text-content-subtle hover:text-content"
                            aria-label={showApiKey ? t("settings.customModels.hidePlain") : t("settings.customModels.showPlain")}
                          >
                            {showApiKey ? <IconEyeOff size={14} /> : <IconEye size={14} />}
                          </button>
                        </div>
                      </label>
                      <label className="block">
                        <span className="mb-1 block text-[0.7857em] font-medium text-content-muted">
                          {t("settings.gemini.baseUrlLabel")}
                        </span>
                        <Input
                          value={baseUrlInput}
                          onChange={(e) => setBaseUrlInput(e.target.value)}
                          placeholder={t("settings.gemini.baseUrlPlaceholder")}
                          className="font-mono"
                        />
                      </label>
                      <div className="flex justify-end gap-2 pt-1">
                        <Button
                          type="button"
                          variant="ghost"
                          size="md"
                          onClick={() => handleSelectItem(activeAccountId || "default")}
                        >
                          {t("common.cancel")}
                        </Button>
                        <Button type="submit" variant="primary" size="md" disabled={savingForm}>
                          {savingForm ? t("settings.saving") : t("settings.gemini.saveAndActivate")}
                        </Button>
                      </div>
                    </form>
                  )}

                  {newMethod === "agent-platform" && (
                    <form
                      onSubmit={(e) => void handleSaveNewNonOAuth(e)}
                      className="space-y-3 rounded-lg border border-edge bg-surface p-4"
                    >
                      <label className="block">
                        <span className="mb-1 block text-[0.7857em] font-medium text-content-muted">
                          {t("settings.gemini.apiKeyNameLabel")}
                        </span>
                        <Input
                          value={newName}
                          onChange={(e) => setNewName(e.target.value)}
                          placeholder={t("settings.gemini.apiKeyNamePlaceholder")}
                          required
                        />
                      </label>
                      <div className="grid grid-cols-[1fr_160px] gap-3">
                        <label className="block">
                          <span className="mb-1 block text-[0.7857em] font-medium text-content-muted">
                            {t("settings.gemini.gcpProjectLabel")}
                          </span>
                          <Input
                            value={gcpProjectInput}
                            onChange={(e) => setGcpProjectInput(e.target.value)}
                            placeholder={t("settings.gemini.gcpProjectPlaceholder")}
                            className="font-mono"
                            required
                          />
                        </label>
                        <label className="block">
                          <span className="mb-1 block text-[0.7857em] font-medium text-content-muted">
                            {t("settings.gemini.gcpLocationLabel")}
                          </span>
                          <Input
                            value={gcpLocationInput}
                            onChange={(e) => setGcpLocationInput(e.target.value)}
                            placeholder="global"
                            className="font-mono"
                          />
                        </label>
                      </div>
                      <p className="text-[0.7143em] leading-relaxed text-content-subtle">
                        {t("settings.gemini.gcpAdcHint")}
                      </p>
                      <div className="flex justify-end gap-2 pt-1">
                        <Button
                          type="button"
                          variant="ghost"
                          size="md"
                          onClick={() => handleSelectItem(activeAccountId || "default")}
                        >
                          {t("common.cancel")}
                        </Button>
                        <Button type="submit" variant="primary" size="md" disabled={savingForm}>
                          {savingForm ? t("settings.saving") : t("settings.gemini.saveAndActivate")}
                        </Button>
                      </div>
                    </form>
                  )}

                  {actionError && (
                    <div className="rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-[0.7857em] text-danger">
                      {actionError}
                    </div>
                  )}
                </section>
              </div>
            </div>
          ) : selectedAccount ? (
            <div className="flex min-h-0 flex-1 flex-col">
              {/* Detail header */}
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-edge bg-surface-card-header px-4 py-2.5">
                <div className="flex min-w-0 items-center gap-2.5">
                  <span
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[11px] font-bold text-white"
                    style={{ background: avatarColor(selectedAccount.id) }}
                    aria-hidden
                  >
                    {selectedAccount.method === "default"
                      ? "⌂"
                      : selectedAccount.name.slice(0, 1).toUpperCase()}
                  </span>
                  {renaming ? (
                    <div className="flex items-center gap-1.5">
                      <Input
                        value={renameDraft}
                        onChange={(e) => setRenameDraft(e.target.value)}
                        className="h-7 w-40 text-xs"
                        autoFocus
                      />
                      <Button
                        type="button"
                        variant="primary"
                        size="sm"
                        onClick={() => void handleSaveRename(selectedAccount)}
                      >
                        {t("settings.gemini.renameSave")}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => setRenaming(false)}
                      >
                        {t("common.cancel")}
                      </Button>
                    </div>
                  ) : (
                    <>
                      <h3 className="truncate text-[0.9286em] font-semibold text-content">
                        {selectedAccount.method === "default"
                          ? t("chat.agyAccount.defaultName")
                          : selectedAccount.name}
                      </h3>
                      <span
                        className={cn(
                          "shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium",
                          selectedAccount.method === "oauth-personal"
                            ? "bg-accent/12 text-accent-strong"
                            : "bg-surface-muted text-content-subtle",
                        )}
                      >
                        {methodBadge(selectedAccount.method)}
                      </span>
                      {selectedAccount.id === activeAccountId ? (
                        <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-success/15 px-2 py-0.5 text-[10.5px] font-semibold text-success">
                          <IconCheck size={11} />
                          {t("settings.gemini.activeStatus")}
                        </span>
                      ) : (
                        <span className="shrink-0 rounded-full bg-surface-muted px-2 py-0.5 text-[10.5px] text-content-subtle">
                          {t("settings.gemini.idleStatus")}
                        </span>
                      )}
                    </>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  {selectedAccount.id !== activeAccountId && (
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      disabled={switchingId !== null}
                      onClick={() => void handleActivate(selectedAccount.id)}
                    >
                      {switchingId === selectedAccount.id
                        ? "..."
                        : t("settings.gemini.setActiveBtn")}
                    </Button>
                  )}
                  {selectedAccount.method === "oauth-personal" && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={startingOAuth || loginState.active || cliBlocked}
                      onClick={() => void startLogin({ reauthAccountId: selectedAccount.id })}
                      className="gap-1"
                    >
                      <IconRefresh size={12} />
                      {t("settings.gemini.reauthBtn")}
                    </Button>
                  )}
                  {(selectedAccount.method === "gemini-api-key" ||
                    selectedAccount.method === "agent-platform") &&
                    !editingConfig && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => beginEditConfig(selectedAccount)}
                        className="gap-1"
                      >
                        <IconPencil size={12} />
                        {t("settings.gemini.editConfigTitle")}
                      </Button>
                    )}
                  {selectedAccount.method !== "default" && !renaming && !editingConfig && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setRenameDraft(selectedAccount.name);
                        setRenaming(true);
                      }}
                      title={t("settings.gemini.renameBtn")}
                    >
                      <IconPencil size={12} />
                    </Button>
                  )}
                  {selectedAccount.method !== "default" && (
                    <Button
                      type="button"
                      variant="danger"
                      size="sm"
                      onClick={() => setPendingDelete(selectedAccount)}
                      className="gap-1"
                    >
                      <IconTrash size={12} />
                      {t("common.delete")}
                    </Button>
                  )}
                </div>
              </div>

              {/* Detail body */}
              <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
                {loginState.active && loginState.reauthAccountId === selectedAccount.id && (
                  <GoogleOAuthWaitingCard
                    loginState={loginState}
                    onCancel={() => void cancelLogin()}
                    onSubmitCode={submitCode}
                  />
                )}
                {loginState.phase === "error" &&
                  loginState.reauthAccountId === selectedAccount.id &&
                  loginState.error && (
                    <div className="rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-[0.7857em] text-danger">
                      {loginState.error}
                    </div>
                  )}

                {actionError && (
                  <div className="rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-[0.7857em] text-danger">
                    {actionError}
                  </div>
                )}

                {editingConfig && (
                  <form
                    onSubmit={(e) => void handleSaveEditConfig(e, selectedAccount)}
                    className="space-y-3 rounded-lg border border-accent/40 bg-surface p-4"
                  >
                    <label className="block">
                      <span className="mb-1 block text-[0.7857em] font-medium text-content-muted">
                        {t("settings.gemini.apiKeyNameLabel")}
                      </span>
                      <Input
                        value={editName}
                        onChange={(e) => setEditName(e.target.value)}
                        required
                      />
                    </label>
                    {selectedAccount.method === "gemini-api-key" ? (
                      <>
                        <label className="block">
                          <span className="mb-1 block text-[0.7857em] font-medium text-content-muted">
                            {t("settings.gemini.apiKeyLabel")}
                          </span>
                          <div className="relative">
                            <Input
                              type={editShowApiKey ? "text" : "password"}
                              value={editApiKey}
                              onChange={(e) => setEditApiKey(e.target.value)}
                              placeholder={t("settings.gemini.apiKeyPlaceholderEdit")}
                              className="pr-8 font-mono"
                              autoComplete="off"
                            />
                            <button
                              type="button"
                              onClick={() => void revealExistingApiKey(selectedAccount.id)}
                              className="absolute right-2 top-1/2 -translate-y-1/2 text-content-subtle hover:text-content"
                              aria-label={
                                editShowApiKey
                                  ? t("settings.customModels.hidePlain")
                                  : t("settings.customModels.showPlain")
                              }
                            >
                              {editShowApiKey ? <IconEyeOff size={14} /> : <IconEye size={14} />}
                            </button>
                          </div>
                        </label>
                        <label className="block">
                          <span className="mb-1 block text-[0.7857em] font-medium text-content-muted">
                            {t("settings.gemini.baseUrlLabel")}
                          </span>
                          <Input
                            value={editBaseUrl}
                            onChange={(e) => setEditBaseUrl(e.target.value)}
                            placeholder={t("settings.gemini.baseUrlPlaceholder")}
                            className="font-mono"
                          />
                        </label>
                      </>
                    ) : (
                      <div className="grid grid-cols-[1fr_160px] gap-3">
                        <label className="block">
                          <span className="mb-1 block text-[0.7857em] font-medium text-content-muted">
                            {t("settings.gemini.gcpProjectLabel")}
                          </span>
                          <Input
                            value={editGcpProject}
                            onChange={(e) => setEditGcpProject(e.target.value)}
                            className="font-mono"
                            required
                          />
                        </label>
                        <label className="block">
                          <span className="mb-1 block text-[0.7857em] font-medium text-content-muted">
                            {t("settings.gemini.gcpLocationLabel")}
                          </span>
                          <Input
                            value={editGcpLocation}
                            onChange={(e) => setEditGcpLocation(e.target.value)}
                            className="font-mono"
                          />
                        </label>
                      </div>
                    )}
                    <div className="flex justify-end gap-2 pt-1">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => setEditingConfig(false)}
                      >
                        {t("common.cancel")}
                      </Button>
                      <Button type="submit" variant="primary" size="sm" disabled={savingForm}>
                        {savingForm ? t("settings.saving") : t("settings.gemini.saveChanges")}
                      </Button>
                    </div>
                  </form>
                )}

                {/* Credential metadata */}
                <section className="space-y-1.5">
                  <h4 className="px-0.5 text-[0.8571em] font-semibold text-content">
                    {t("settings.gemini.sectionInfo")}
                  </h4>
                  <div className="rounded-lg border border-edge bg-surface p-3.5">
                    <dl className="grid grid-cols-[120px_1fr] gap-x-3 gap-y-2 text-[0.8571em]">
                      <dt className="text-content-subtle">{t("settings.gemini.fieldName")}</dt>
                      <dd className="font-medium text-content">
                        {selectedAccount.method === "default"
                          ? t("chat.agyAccount.defaultName")
                          : selectedAccount.name}
                      </dd>

                      <dt className="text-content-subtle">{t("settings.gemini.fieldMethod")}</dt>
                      <dd className="text-content">{methodLongDesc(selectedAccount.method)}</dd>

                      <dt className="text-content-subtle">{t("settings.gemini.fieldIdentity")}</dt>
                      <dd className="break-all font-mono text-[0.85em] text-content">
                        {selectedAccount.hint ?? "—"}
                      </dd>

                      {selectedAccount.baseUrl && (
                        <>
                          <dt className="text-content-subtle">Base URL</dt>
                          <dd className="break-all font-mono text-[0.85em] text-content-muted">
                            {selectedAccount.baseUrl}
                          </dd>
                        </>
                      )}

                      <dt className="text-content-subtle">
                        {t("settings.gemini.fieldIsolationDir")}
                      </dt>
                      <dd className="break-all font-mono text-[0.85em] text-content-muted">
                        {selectedAccount.method === "default"
                          ? "~/.gemini/antigravity-cli"
                          : `userData/antigravity-homes/${selectedAccount.id}`}
                      </dd>

                      <dt className="text-content-subtle">{t("settings.gemini.fieldCreatedAt")}</dt>
                      <dd className="text-content-muted">
                        {selectedAccount.method === "default"
                          ? t("chat.agyAccount.methodDefault")
                          : formatCreatedAt(selectedAccount.createdAt, locale)}
                      </dd>
                    </dl>
                  </div>
                </section>

                {/* Quota section */}
                <section className="space-y-1.5">
                  <div className="flex items-center justify-between px-0.5">
                    <h4 className="text-[0.8571em] font-semibold text-content">
                      {t("settings.gemini.sectionQuota")}
                    </h4>
                    {selectedAccount.id === activeAccountId &&
                      selectedAccount.method !== "gemini-api-key" &&
                      selectedAccount.method !== "agent-platform" && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={usageLoading}
                          onClick={() => void refreshUsage({ force: true })}
                          className="gap-1"
                        >
                          <IconRefresh
                            size={12}
                            className={cn(usageLoading && "animate-spin")}
                          />
                          {t("settings.gemini.quotaRefresh")}
                        </Button>
                      )}
                  </div>

                  {selectedAccount.method === "gemini-api-key" ||
                  selectedAccount.method === "agent-platform" ? (
                    <div className="rounded-lg border border-edge bg-surface p-3.5">
                      <div className="text-[0.8571em] font-medium text-content">
                        {t("settings.gemini.quotaUnmeteredTitle")}
                      </div>
                      <p className="mt-0.5 text-[0.75em] text-content-subtle">
                        {t("settings.gemini.quotaUnmeteredDesc")}
                      </p>
                    </div>
                  ) : selectedAccount.id !== activeAccountId ? (
                    <div className="flex items-center justify-between gap-3 rounded-lg border border-edge bg-surface p-3.5">
                      <span className="text-[0.7857em] text-content-subtle">
                        {t("settings.gemini.quotaSwitchHint")}
                      </span>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => void handleActivate(selectedAccount.id)}
                      >
                        {t("settings.gemini.setActiveBtn")}
                      </Button>
                    </div>
                  ) : usageLoading && !usage ? (
                    <div className="flex items-center gap-2 rounded-lg border border-edge bg-surface p-3.5 text-[0.7857em] text-content-muted">
                      <IconLoader2 size={14} className="animate-spin text-accent" />
                      <span>{t("chat.agyUsage.loading")}</span>
                    </div>
                  ) : usage?.ok && usage.groups.length > 0 ? (
                    <div className="space-y-2.5">
                      {usage.groups.map((group) => (
                        <div
                          key={group.name}
                          className="rounded-lg border border-edge bg-surface p-3.5"
                        >
                          <div className="mb-2 text-[0.7857em] font-semibold text-content">
                            {group.name}
                          </div>
                          <div className="grid grid-cols-2 gap-2.5">
                            {group.buckets.map((bucket: AntigravityUsageBucket) => {
                              const pct = Math.max(
                                0,
                                Math.min(100, Math.round(bucket.remainingPercent)),
                              );
                              const cd = formatResetCountdown(bucket.resetsAt, locale);
                              return (
                                <div
                                  key={bucket.id}
                                  className="rounded-md border border-edge/70 bg-surface-card-well p-2.5"
                                >
                                  <div className="flex items-center justify-between text-[0.75em]">
                                    <span className="font-medium text-content-muted">
                                      {bucket.name || bucket.window}
                                    </span>
                                    <span className="font-mono font-semibold text-content">
                                      {t("chat.agyUsage.remaining", { pct })}
                                    </span>
                                  </div>
                                  <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-edge/60">
                                    <div
                                      className={cn(
                                        "h-full rounded-full transition-all",
                                        quotaFillClass(pct),
                                      )}
                                      style={{ width: `${pct}%` }}
                                    />
                                  </div>
                                  <div className="mt-1 text-[0.7143em] text-content-subtle">
                                    {cd === ""
                                      ? t("chat.agyUsage.resetSoon")
                                      : cd
                                        ? t("chat.agyUsage.resetsIn", { time: cd })
                                        : "—"}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="rounded-lg border border-edge bg-surface p-3.5 text-[0.7857em] text-content-subtle">
                      {usage?.error ?? t("chat.agyUsage.unavailable")}
                    </div>
                  )}
                </section>

                {/* Isolation & security note */}
                <section className="space-y-1.5">
                  <h4 className="px-0.5 text-[0.8571em] font-semibold text-content">
                    {t("settings.gemini.sectionIsolation")}
                  </h4>
                  <div className="rounded-lg border border-edge bg-surface p-3.5 text-[0.7857em] leading-relaxed text-content-muted">
                    {selectedAccount.method === "default"
                      ? t("settings.gemini.isolationDefaultDesc")
                      : t("settings.gemini.isolationIsolatedDesc")}
                  </div>
                </section>
              </div>
            </div>
          ) : null}
        </div>
      </div>

      <ConfirmDialog
        open={pendingDelete != null}
        title={t("settings.gemini.deleteTitle")}
        description={
          pendingDelete
            ? t("settings.gemini.deleteConfirm", { name: pendingDelete.name })
            : ""
        }
        confirmText={t("common.delete")}
        danger
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null);
        }}
        onConfirm={() => void handleConfirmDelete()}
      />
    </>
  );
}
