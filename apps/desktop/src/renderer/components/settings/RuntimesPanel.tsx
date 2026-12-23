/**
 * Agent 设置面板 (RuntimesPanel)。
 *
 * 托管运行时下载/回滚系统已移除；各 Agent 会话直接运行用户本机安装的 CLI。
 * 本面板仅保留终端 CLI 命令行环境的检测、启用开关与 npm 安装/更新/卸载。
 */
import { useEffect, useState } from "react";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { api } from "@renderer/lib/api.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { Button, Switch } from "@renderer/components/ui/index.js";
import { PanelHeader } from "./PanelHeader.js";
import { SettingsSection } from "./SettingsSection.js";
import type { TerminalCliCheckResult, TerminalCliStatus } from "@contracts/ipc";
import { getProviderIcon } from "@renderer/lib/providerIcon.js";
import { TERMINAL_CLI_FALLBACK_LABELS } from "@renderer/lib/terminalCli.js";
import {
  IconCheck,
  IconX,
  IconRefresh,
  IconTrash,
  IconLoader2,
  IconAlertTriangle,
  IconDownload,
  IconPackage,
  IconSearch,
  IconTerminal2,
} from "@renderer/lib/icons.js";

export function RuntimesPanel() {
  const { t } = useI18n();

  return (
    <div className="mx-auto flex h-full w-full max-w-4xl min-h-0 flex-col">
      <PanelHeader
        className="mb-3"
        title={t("settings.runtimes.title")}
        icon={IconPackage}
      />

      <div className="min-h-0 flex-1 space-y-6 overflow-y-auto pb-10">
        <TerminalCliSection />
      </div>
    </div>
  );
}

/* ───────────────────────── 终端命令行环境模块 ───────────────────────── */

function cliSemver(version: string | undefined): string | null {
  if (!version) return null;
  const m = version.match(/\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)*/);
  return m ? m[0] : null;
}

function compareSemver(a: string, b: string): number {
  const pa = a.split(/[.+-]/).map((n) => parseInt(n, 10) || 0);
  const pb = b.split(/[.+-]/).map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

function TerminalCliSection() {
  const { t } = useI18n();
  const [clis, setClis] = useState<TerminalCliStatus[]>([]);
  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(false);
  const [checkResults, setCheckResults] = useState<Record<string, TerminalCliCheckResult>>({});
  const [lastCheckAt, setLastCheckAt] = useState<string | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);

  const reload = async (): Promise<void> => {
    try {
      const res = await api.terminal.cliList();
      setClis(res.clis);
    } catch (err) {
      console.error("terminal.cliList failed:", err);
    } finally {
      setLoading(false);
    }
  };

  const doCheckUpdates = async (): Promise<void> => {
    setChecking(true);
    setCheckError(null);
    try {
      const res = await api.terminal.cliCheckUpdates();
      const map: Record<string, TerminalCliCheckResult> = {};
      for (const item of res.results) map[item.providerId] = item;
      setCheckResults(map);
      setLastCheckAt(new Date().toLocaleTimeString());
    } catch (err) {
      setCheckError(err instanceof Error ? err.message : String(err));
    } finally {
      setChecking(false);
    }
  };

  useEffect(() => {
    void reload();
  }, []);

  return (
    <SettingsSection
      title={t("settings.terminalCli.section")}
      desc={t("settings.terminalCli.sectionDesc")}
      icon={IconTerminal2}
    >
      {!loading && (
        <div className="flex flex-wrap items-center justify-between gap-2 bg-surface-muted/20 px-4 py-2 text-xs">
          <div className="text-content-subtle">
            {checkError ? (
              <span className="text-danger">{t("settings.terminalCli.checkFailed", { error: checkError })}</span>
            ) : lastCheckAt ? (
              <span>{t("settings.terminalCli.lastCheckAt", { time: lastCheckAt })}</span>
            ) : null}
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void doCheckUpdates()}
            disabled={checking}
          >
            {checking ? (
              <IconLoader2 size={12} className="animate-spin" />
            ) : (
              <IconSearch size={12} />
            )}
            <span>{checking ? t("settings.terminalCli.checking") : t("settings.terminalCli.checkNow")}</span>
          </Button>
        </div>
      )}

      {loading ? (
        <div className="flex items-center justify-center gap-2 px-4 py-8 text-xs text-content-subtle">
          <IconLoader2 size={14} className="animate-spin text-accent" />
          <span>{t("settings.terminalCli.loading")}</span>
        </div>
      ) : (
        <div className="divide-y divide-edge">
          {clis.map((cli) => (
            <TerminalCliRow
              key={cli.providerId}
              cli={cli}
              check={checkResults[cli.providerId]}
              onReload={reload}
            />
          ))}
        </div>
      )}
    </SettingsSection>
  );
}

function TerminalCliRow({
  cli,
  check,
  onReload,
}: {
  cli: TerminalCliStatus;
  check?: TerminalCliCheckResult;
  onReload: () => Promise<void>;
}) {
  const { t } = useI18n();
  const enabled = useSessionStore((s) => s.terminalCliEnabled[cli.providerId] !== false);
  const setTerminalCliEnabled = useSessionStore((s) => s.setTerminalCliEnabled);
  const brand = getProviderIcon(cli.providerId);
  const BrandIcon = brand.Icon;

  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const label = TERMINAL_CLI_FALLBACK_LABELS[cli.providerId] ?? cli.providerId;
  const current = cliSemver(cli.version);
  const latest = check?.latestVersion ?? null;
  const updatable = Boolean(
    cli.manageMode === "npm" &&
    cli.installed &&
    latest &&
    (!current || compareSemver(current, latest) < 0),
  );

  const doInstall = async () => {
    setBusy(true);
    setActionError(null);
    try {
      const res = await api.terminal.cliInstall({ providerId: cli.providerId });
      if (!res.ok) {
        setActionError(
          res.error === "npm-removed"
            ? t("settings.terminalCli.npmRemovedHint")
            : t("settings.terminalCli.installFailed", { error: res.error ?? "" }),
        );
      }
      await onReload();
    } finally {
      setBusy(false);
    }
  };

  const doUninstall = async () => {
    if (!confirm(t("settings.terminalCli.removeConfirm", { name: label }))) return;
    setBusy(true);
    setActionError(null);
    try {
      const res = await api.terminal.cliUninstall({ providerId: cli.providerId });
      if (!res.ok) {
        setActionError(
          res.error === "npm-removed"
            ? t("settings.terminalCli.npmRemovedHint")
            : t("settings.terminalCli.uninstallFailed", { error: res.error ?? "" }),
        );
      }
      await onReload();
    } finally {
      setBusy(false);
    }
  };

  const detail = cli.installed
    ? [current ? `v${current}` : cli.version, cli.path].filter(Boolean).join(" · ")
    : cli.manageMode === "npm"
      ? (cli.packageName ?? "")
      : t("settings.terminalCli.externalHint");

  return (
    <div className="flex flex-col gap-2 px-4 py-3 transition-colors hover:bg-surface-hover/30">
      <div className="flex flex-wrap items-center justify-between gap-3">
        {/* 左侧：品牌图标 + 名称 + 状态徽章 */}
        <div className="flex items-center gap-2.5 min-w-44">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-edge bg-surface-muted/60 p-1.5">
            <BrandIcon size={16} className={brand.color} />
          </div>
          <div>
            <span className="text-xs font-semibold text-content">{label}</span>
          </div>
          {!enabled ? (
            <span className="inline-flex shrink-0 items-center rounded-full bg-surface-hover px-1.5 py-0.5 text-[0.6875em] text-content-subtle">
              {t("settings.terminalCli.statusDisabled")}
            </span>
          ) : cli.installed ? (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-accent/10 px-1.5 py-0.5 text-[0.6875em] text-accent">
              <IconCheck size={9} />
              {t("settings.terminalCli.statusInstalled")}
            </span>
          ) : (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-surface-hover px-1.5 py-0.5 text-[0.6875em] text-content-subtle">
              <IconX size={9} />
              {t("settings.terminalCli.statusNotInstalled")}
            </span>
          )}
        </div>

        {/* 中间：版本与路径 */}
        <div
          className="min-w-0 flex-1 truncate text-left text-xs text-content-subtle font-mono"
          title={cli.path ?? detail}
        >
          {detail}
        </div>

        {/* 右侧：开关与动作 */}
        <div className="flex shrink-0 items-center gap-2">
          <Switch
            checked={enabled}
            disabled={busy}
            onCheckedChange={(v) => setTerminalCliEnabled(cli.providerId, v)}
            label={enabled ? t("settings.on") : t("settings.off")}
          />

          {cli.manageMode === "npm" ? (
            <>
              {!cli.installed ? (
                <Button variant="primary" size="sm" onClick={doInstall} disabled={busy}>
                  {busy ? <IconLoader2 size={12} className="animate-spin" /> : <IconDownload size={12} />}
                  <span>{t("settings.terminalCli.install")}</span>
                </Button>
              ) : (
                <>
                  <Button
                    variant={updatable ? "primary" : "outline"}
                    size="sm"
                    onClick={doInstall}
                    disabled={busy}
                    title={t("settings.terminalCli.reinstallHint")}
                  >
                    {busy ? <IconLoader2 size={12} className="animate-spin" /> : <IconRefresh size={12} />}
                    <span>
                      {updatable && latest
                        ? t("settings.terminalCli.updateTo", { v: latest })
                        : t("settings.terminalCli.update")}
                    </span>
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={doUninstall}
                    disabled={busy}
                    className="text-danger hover:bg-danger/10"
                  >
                    <IconTrash size={12} />
                    <span>{t("settings.terminalCli.uninstall")}</span>
                  </Button>
                </>
              )}
            </>
          ) : (
            !cli.installed && (
              <Button variant="primary" size="sm" onClick={doInstall} disabled={busy}>
                {busy ? <IconLoader2 size={12} className="animate-spin" /> : <IconDownload size={12} />}
                <span>{t("settings.terminalCli.download")}</span>
              </Button>
            )
          )}
        </div>
      </div>

      {/* 可更新提示或异常错误 */}
      {updatable && latest && !actionError && (
        <div className="text-xs text-warning">
          {t("settings.terminalCli.verdict.updatable", { from: current ?? "?", to: latest })}
        </div>
      )}
      {actionError && (
        <div className="flex items-start gap-1.5 rounded-md bg-danger/10 px-2.5 py-1 text-xs text-danger">
          <IconAlertTriangle size={12} className="mt-0.5 shrink-0" />
          <span className="break-all">{actionError}</span>
        </div>
      )}
    </div>
  );
}
