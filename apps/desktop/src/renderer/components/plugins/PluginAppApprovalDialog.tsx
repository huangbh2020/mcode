/**
 * Plugin Platform v2 — Permission & execution-tier approval modal.
 *
 * Replaces the cramped unpadded inline popup with Mcode's standard
 * header / scrollable-body / footer modal layout, risk-aware posture
 * styling, and human-readable capability descriptions.
 */
import type { ComponentType } from "react";
import type {
  LocalizedText,
  PluginAppCapability,
  PluginAppExecution,
  PluginAppInfo,
} from "@contracts/ipc";
import { Button, Dialog } from "@renderer/components/ui/index.js";
import { cn } from "@renderer/lib/cn.js";
import { useI18n, type MessageId } from "@renderer/lib/i18n/index.js";
import {
  IconAlertTriangle,
  IconBell,
  IconCode,
  IconDatabase,
  IconExternalLink,
  IconFileCode2,
  IconFolderOpen,
  IconLayoutSidebarRight,
  IconLoader2,
  IconMessage,
  IconPalette,
  IconSettings,
  IconShieldCheck,
  IconSparkles,
  IconTerminal2,
  IconX,
  type TablerIconProps,
} from "@renderer/lib/icons.js";
import { PluginIcon } from "./PluginIcon.js";

export function resolveLocalized(text: LocalizedText | undefined, locale: "zh" | "en"): string {
  if (!text) return "";
  if (typeof text === "string") return text;
  return locale === "en" ? text.en : text.zh;
}

export function tierLabelKey(tier: PluginAppExecution): MessageId {
  switch (tier) {
    case "data":
      return "settings.pluginApps.tierData";
    case "declarative":
      return "settings.pluginApps.tierDeclarative";
    case "sandboxed-ui":
      return "settings.pluginApps.tierSandboxedUi";
    case "trusted-worker":
      return "settings.pluginApps.tierTrustedWorker";
  }
}

export function tierBadgeClass(tier: PluginAppExecution): string {
  switch (tier) {
    case "data":
      return "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400";
    case "declarative":
      return "bg-sky-500/10 text-sky-600 dark:text-sky-400";
    case "sandboxed-ui":
      return "bg-amber-500/10 text-amber-600 dark:text-amber-400";
    case "trusted-worker":
      return "bg-rose-500/10 text-rose-600 dark:text-rose-400";
  }
}

function tierDescKey(tier: PluginAppExecution): MessageId {
  switch (tier) {
    case "data":
      return "settings.pluginApps.tierDataDesc";
    case "declarative":
      return "settings.pluginApps.tierDeclarativeDesc";
    case "sandboxed-ui":
      return "settings.pluginApps.tierSandboxedUiDesc";
    case "trusted-worker":
      return "settings.pluginApps.tierTrustedWorkerDesc";
  }
}

interface CapabilityMeta {
  titleKey: MessageId;
  descKey: MessageId;
  icon: ComponentType<TablerIconProps>;
  risk: "low" | "medium" | "high";
}

const CAPABILITY_META: Record<PluginAppCapability, CapabilityMeta> = {
  "themes:apply": {
    titleKey: "settings.pluginApps.cap.themesApply.title",
    descKey: "settings.pluginApps.cap.themesApply.desc",
    icon: IconPalette,
    risk: "low",
  },
  "syntaxes:apply": {
    titleKey: "settings.pluginApps.cap.syntaxesApply.title",
    descKey: "settings.pluginApps.cap.syntaxesApply.desc",
    icon: IconCode,
    risk: "low",
  },
  "ui:panel": {
    titleKey: "settings.pluginApps.cap.uiPanel.title",
    descKey: "settings.pluginApps.cap.uiPanel.desc",
    icon: IconLayoutSidebarRight,
    risk: "low",
  },
  "ui:editor": {
    titleKey: "settings.pluginApps.cap.uiEditor.title",
    descKey: "settings.pluginApps.cap.uiEditor.desc",
    icon: IconFileCode2,
    risk: "low",
  },
  "workspace:read": {
    titleKey: "settings.pluginApps.cap.workspaceRead.title",
    descKey: "settings.pluginApps.cap.workspaceRead.desc",
    icon: IconFolderOpen,
    risk: "medium",
  },
  "session:read": {
    titleKey: "settings.pluginApps.cap.sessionRead.title",
    descKey: "settings.pluginApps.cap.sessionRead.desc",
    icon: IconMessage,
    risk: "medium",
  },
  "terminal:send": {
    titleKey: "settings.pluginApps.cap.terminalSend.title",
    descKey: "settings.pluginApps.cap.terminalSend.desc",
    icon: IconTerminal2,
    risk: "high",
  },
  "storage:own": {
    titleKey: "settings.pluginApps.cap.storageOwn.title",
    descKey: "settings.pluginApps.cap.storageOwn.desc",
    icon: IconDatabase,
    risk: "low",
  },
  "settings:own": {
    titleKey: "settings.pluginApps.cap.settingsOwn.title",
    descKey: "settings.pluginApps.cap.settingsOwn.desc",
    icon: IconSettings,
    risk: "low",
  },
  "shell:openExternal": {
    titleKey: "settings.pluginApps.cap.shellOpenExternal.title",
    descKey: "settings.pluginApps.cap.shellOpenExternal.desc",
    icon: IconExternalLink,
    risk: "high",
  },
  "chat:mention": {
    titleKey: "settings.pluginApps.cap.chatMention.title",
    descKey: "settings.pluginApps.cap.chatMention.desc",
    icon: IconMessage,
    risk: "medium",
  },
  "chat:tools": {
    titleKey: "settings.pluginApps.cap.chatTools.title",
    descKey: "settings.pluginApps.cap.chatTools.desc",
    icon: IconTerminal2,
    risk: "high",
  },
  "ai:complete": {
    titleKey: "settings.pluginApps.cap.aiComplete.title",
    descKey: "settings.pluginApps.cap.aiComplete.desc",
    icon: IconSparkles,
    risk: "medium",
  },
  "notifications:webhook": {
    titleKey: "settings.pluginApps.cap.notificationsWebhook.title",
    descKey: "settings.pluginApps.cap.notificationsWebhook.desc",
    icon: IconBell,
    risk: "medium",
  },
};

export interface PluginAppApprovalDialogProps {
  plugin: PluginAppInfo | null;
  busy: boolean;
  onClose: () => void;
  onApprove: (plugin: PluginAppInfo) => Promise<void> | void;
}

export function PluginAppApprovalDialog({
  plugin,
  busy,
  onClose,
  onApprove,
}: PluginAppApprovalDialogProps) {
  const { t, locale } = useI18n();

  const isTrustedWorker = plugin?.execution === "trusted-worker";
  const hasElevatedCap = Boolean(
    plugin?.capabilities.some((cap) => CAPABILITY_META[cap]?.risk === "high"),
  );
  const isHighRisk = isTrustedWorker || hasElevatedCap;

  const bannerKey: MessageId = isTrustedWorker
    ? "settings.pluginApps.approvalDescTrustedWorker"
    : hasElevatedCap
      ? "settings.pluginApps.approvalDescElevated"
      : "settings.pluginApps.approvalDesc";

  return (
    <Dialog.Root
      open={plugin != null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop />
        <Dialog.Popup className="flex max-h-[84vh] w-[min(520px,92vw)] max-w-none flex-col overflow-hidden rounded-xl p-0">
          {plugin && (
            <>
              {/* Header */}
              <div className="flex shrink-0 items-start justify-between gap-3 border-b border-edge px-5 py-3.5">
                <div className="flex min-w-0 items-center gap-3">
                  <div
                    className={cn(
                      "flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border",
                      isHighRisk
                        ? "border-amber-500/30 bg-amber-500/10 text-amber-500"
                        : "border-edge bg-surface-muted/70 text-accent",
                    )}
                  >
                    <PluginIcon icon={plugin.resolvedIcon} size={18} />
                  </div>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Dialog.Title className="text-sm font-semibold text-content">
                        {t("settings.pluginApps.approvalTitle")}
                      </Dialog.Title>
                      {plugin.isDev && (
                        <span className="rounded bg-accent/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-accent-strong">
                          {t("settings.pluginApps.devBadge")}
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 truncate text-xs text-content-subtle">
                      <span className="font-medium text-content-muted">
                        {resolveLocalized(plugin.displayName, locale) || plugin.key}
                      </span>{" "}
                      <span className="font-mono text-[11px] opacity-80">
                        ({plugin.key} v{plugin.version})
                      </span>
                    </p>
                  </div>
                </div>

                <Dialog.Close
                  aria-label={t("common.close")}
                  className="static right-auto top-auto flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-content-subtle transition-colors hover:bg-surface-hover hover:text-content"
                >
                  <IconX size={15} />
                </Dialog.Close>
              </div>

              {/* Scrollable body */}
              <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
                {/* Risk-aware notice */}
                <div
                  className={cn(
                    "flex items-start gap-2.5 rounded-lg border px-3.5 py-2.5 text-xs leading-relaxed",
                    isHighRisk
                      ? "border-amber-500/35 bg-amber-500/[0.06] text-content-muted"
                      : "border-edge bg-surface-muted/45 text-content-muted",
                  )}
                >
                  {isHighRisk ? (
                    <IconAlertTriangle size={16} className="mt-0.5 shrink-0 text-amber-500" />
                  ) : (
                    <IconShieldCheck size={16} className="mt-0.5 shrink-0 text-accent" />
                  )}
                  <span>{t(bannerKey)}</span>
                </div>

                {/* Execution tier & source card */}
                <div className="divide-y divide-edge rounded-lg border border-edge bg-surface-card/60 text-xs">
                  <div className="px-3.5 py-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[11px] font-medium text-content-subtle">
                        {t("settings.pluginApps.approvalTier")}
                      </span>
                      <div className="flex items-center gap-1.5">
                        <span
                          className={cn(
                            "rounded px-1.5 py-0.5 text-[11px] font-medium",
                            tierBadgeClass(plugin.execution),
                          )}
                        >
                          {t(tierLabelKey(plugin.execution))}
                        </span>
                        <code className="rounded bg-surface-muted px-1.5 py-0.5 font-mono text-[11px] text-content-subtle">
                          {plugin.execution}
                        </code>
                      </div>
                    </div>
                    <p className="mt-1.5 text-[11.5px] leading-relaxed text-content-muted">
                      {t(tierDescKey(plugin.execution))}
                    </p>
                  </div>

                  <div className="px-3.5 py-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] font-medium text-content-subtle">
                        {t("settings.pluginApps.approvalSource")}
                      </span>
                      <span className="rounded bg-surface-muted px-1.5 py-0.5 font-mono text-[10.5px] font-medium uppercase tracking-wide text-content-muted">
                        {plugin.sourceKind}
                      </span>
                    </div>
                    <div className="mt-1.5 select-all break-all rounded-md bg-surface-muted/60 px-2.5 py-1.5 font-mono text-[11px] leading-snug text-content-muted">
                      {plugin.sourceIdentity}
                    </div>
                  </div>
                </div>

                {/* Requested capabilities */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-content">
                      {t("settings.pluginApps.approvalCaps")}
                    </span>
                    {plugin.capabilities.length > 0 && (
                      <span className="rounded-full bg-surface-muted px-2 py-0.5 text-[11px] font-medium text-content-subtle">
                        {plugin.capabilities.length}
                      </span>
                    )}
                  </div>

                  {plugin.capabilities.length === 0 ? (
                    <div className="flex items-center gap-2 rounded-lg border border-edge bg-surface-card/40 px-3.5 py-2.5 text-xs text-content-subtle">
                      <IconShieldCheck size={14} className="shrink-0 text-emerald-500" />
                      <span>{t("settings.pluginApps.approvalNoCaps")}</span>
                    </div>
                  ) : (
                    <div className="divide-y divide-edge rounded-lg border border-edge bg-surface-card/60">
                      {plugin.capabilities.map((cap) => {
                        const meta = CAPABILITY_META[cap];
                        const CapIcon = meta?.icon ?? IconShieldCheck;
                        const capHighRisk = meta?.risk === "high";
                        return (
                          <div key={cap} className="flex items-start gap-2.5 px-3.5 py-2.5">
                            <span
                              className={cn(
                                "mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md",
                                capHighRisk
                                  ? "bg-amber-500/10 text-amber-600 dark:text-amber-400"
                                  : "bg-surface-muted text-content-muted",
                              )}
                            >
                              <CapIcon size={14} />
                            </span>
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                                <span className="text-xs font-medium text-content">
                                  {meta ? t(meta.titleKey) : cap}
                                </span>
                                <code className="rounded border border-edge bg-surface-muted/80 px-1.5 py-0.5 font-mono text-[10.5px] text-content-subtle">
                                  {cap}
                                </code>
                              </div>
                              {meta && (
                                <p className="mt-0.5 text-[11.5px] leading-snug text-content-subtle">
                                  {t(meta.descKey)}
                                </p>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Diff against previous approved version */}
                {plugin.approvalDiff && plugin.approvalDiff.previousFingerprint && (
                  <div className="rounded-lg border border-amber-500/30 bg-amber-500/[0.06] px-3.5 py-2.5 text-xs">
                    <div className="mb-1.5 flex items-center gap-1.5 font-medium text-content">
                      <IconAlertTriangle size={14} className="shrink-0 text-amber-500" />
                      <span>{t("settings.pluginApps.approvalDiffTitle")}</span>
                    </div>
                    <ul className="list-disc space-y-1 pl-4 text-[11.5px] leading-relaxed text-content-muted">
                      {plugin.approvalDiff.executionChanged && (
                        <li>
                          {t("settings.pluginApps.approvalDiffTier", {
                            from: `${t(tierLabelKey(plugin.approvalDiff.executionChanged.from))} (${plugin.approvalDiff.executionChanged.from})`,
                            to: `${t(tierLabelKey(plugin.approvalDiff.executionChanged.to))} (${plugin.approvalDiff.executionChanged.to})`,
                          })}
                        </li>
                      )}
                      {plugin.approvalDiff.addedCapabilities.length > 0 && (
                        <li>
                          {t("settings.pluginApps.approvalDiffCaps", {
                            caps: plugin.approvalDiff.addedCapabilities.join(", "),
                          })}
                        </li>
                      )}
                      {plugin.approvalDiff.addedPanels.length > 0 && (
                        <li>
                          {t("settings.pluginApps.approvalDiffPanels", {
                            items: plugin.approvalDiff.addedPanels.join(", "),
                          })}
                        </li>
                      )}
                      {plugin.approvalDiff.addedCustomEditors.length > 0 && (
                        <li>
                          {t("settings.pluginApps.approvalDiffEditors", {
                            items: plugin.approvalDiff.addedCustomEditors.join(", "),
                          })}
                        </li>
                      )}
                      {plugin.approvalDiff.addedMentions.length > 0 && (
                        <li>
                          {t("settings.pluginApps.approvalDiffMentions", {
                            items: plugin.approvalDiff.addedMentions.join(", "),
                          })}
                        </li>
                      )}
                      {plugin.approvalDiff.addedMainEntry && (
                        <li>{t("settings.pluginApps.approvalDiffWorker")}</li>
                      )}
                      {plugin.approvalDiff.sourceChanged && (
                        <li>{t("settings.pluginApps.approvalDiffSource")}</li>
                      )}
                    </ul>
                  </div>
                )}
              </div>

              {/* Footer */}
              <div className="flex shrink-0 items-center justify-end gap-2 border-t border-edge bg-surface-muted/25 px-5 py-3">
                <Button variant="ghost" size="sm" onClick={onClose}>
                  {t("settings.pluginApps.cancel")}
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={busy}
                  onClick={() => void onApprove(plugin)}
                >
                  {busy && <IconLoader2 size={13} className="mr-1.5 animate-spin" />}
                  {t("settings.pluginApps.approveAndEnable")}
                </Button>
              </div>
            </>
          )}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
