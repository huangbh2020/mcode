/**
 * ScheduledTaskApprovalCard — interactive proposal card rendered in chat from
 * either the `automation_propose` MCP tool (all 5 providers) or a legacy
 * ```scheduled_task_proposal fenced JSON block.
 *
 * Users can inline-tweak schedule, execution provider/model/effort/permission,
 * bound `@plugin` references, and prompt right on the card before clicking
 * Confirm — or jump straight into the Tasks Center unified composer.
 */
import { memo, useEffect, useMemo, useState } from "react";
import { cn } from "@renderer/lib/cn.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { useToastStore } from "@renderer/stores/toastStore.js";
import { Button } from "@renderer/components/ui/index.js";
import {
  IconAlertCircle,
  IconArrowRight,
  IconCalendar,
  IconCheck,
  IconChevronDown,
  IconChevronUp,
  IconClock,
  IconCopy,
  IconPlus,
  IconPuzzle,
  IconSparkles,
  IconX,
} from "@renderer/lib/icons.js";
import {
  AutomationPluginRefSchema,
  AutomationScheduleSchema,
  computeNextRun,
  type AutomationPluginRef,
  type AutomationSchedule,
} from "@contracts/automation";
import {
  AutomationWebhookConfigSchema,
  DEFAULT_AUTOMATION_WEBHOOK_CONFIG,
  type AutomationWebhookConfig,
  type LocalizedText,
} from "@contracts/ipc";
import { AutomationWebhookSection } from "@renderer/components/automation/AutomationWebhookSection.js";
import {
  describeSchedule,
  fmtClock,
  formatUntil,
} from "@renderer/components/automation/automationFormat.js";
import { ScheduleEditor } from "@renderer/components/automation/ScheduleEditor.js";
import { ProviderDropdown } from "@renderer/components/chat/ProviderDropdown.js";
import { ModelDropdown } from "@renderer/components/chat/ModelDropdown.js";
import { PermissionChip } from "@renderer/components/chat/EffortPermissionControl.js";
import {
  coerceEffortValue,
  defaultEffortForLevels,
  resolveEffortLevels,
} from "@renderer/lib/thinkingLevels.js";

interface TaskProposalData {
  action: "create" | "update";
  targetTaskId?: string;
  title: string;
  schedule: AutomationSchedule;
  prompt: string;
  projectId?: string;
  providerId?: string;
  model?: string;
  customModelId?: string | null;
  antigravityAccountId?: string | null;
  effort?: string;
  permissionMode?: string;
  pluginRefs: AutomationPluginRef[];
  filePaths: string[];
  skillNames: string[];
  webhookConfig: AutomationWebhookConfig | null;
}

interface ScheduledTaskApprovalCardProps {
  rawJson: string;
  className?: string;
}

function resolveLoc(text: LocalizedText | undefined, locale: "zh" | "en"): string {
  if (!text) return "";
  if (typeof text === "string") return text;
  return locale === "en" ? text.en : text.zh;
}

function formatPluginRef(ref: AutomationPluginRef): string {
  return ref.mode === "plugin" ? `@${ref.prefix}` : `@${ref.prefix}:${ref.label}`;
}

function pluginRefKey(ref: AutomationPluginRef): string {
  return ref.mode === "plugin"
    ? `p:${ref.pluginKey}`
    : `i:${ref.pluginKey}:${ref.mentionId}:${ref.itemId}`;
}

function extractProposal(raw: string): TaskProposalData | null {
  const trimmed = raw.trim();
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const obj = JSON.parse(trimmed.slice(start, end + 1)) as Record<string, unknown>;
    const schedResult = AutomationScheduleSchema.safeParse(obj.schedule);
    if (!schedResult.success) return null;
    const action = obj.action === "update" ? "update" : "create";
    const targetTaskId = typeof obj.targetTaskId === "string" && obj.targetTaskId.trim() ? obj.targetTaskId.trim() : undefined;
    const title = typeof obj.title === "string" && obj.title.trim() ? obj.title.trim() : "未命名定时任务";
    const prompt = typeof obj.prompt === "string" ? obj.prompt.trim() : "";
    const skillNames = Array.isArray(obj.skillNames)
      ? obj.skillNames.filter((s): s is string => typeof s === "string")
      : [];
    const filePaths = Array.isArray(obj.filePaths)
      ? obj.filePaths.filter((s): s is string => typeof s === "string")
      : [];
    const pluginRefs: AutomationPluginRef[] = [];
    if (Array.isArray(obj.pluginRefs)) {
      for (const item of obj.pluginRefs) {
        const parsed = AutomationPluginRefSchema.safeParse(item);
        if (parsed.success) pluginRefs.push(parsed.data);
      }
    }
    const parsedWebhook = obj.webhookConfig
      ? AutomationWebhookConfigSchema.safeParse(obj.webhookConfig)
      : null;
    return {
      action,
      targetTaskId,
      title,
      schedule: schedResult.data,
      prompt,
      projectId: typeof obj.projectId === "string" ? obj.projectId : undefined,
      providerId: typeof obj.providerId === "string" ? obj.providerId : undefined,
      model: typeof obj.model === "string" ? obj.model : undefined,
      customModelId:
        typeof obj.customModelId === "string" || obj.customModelId === null
          ? obj.customModelId
          : undefined,
      antigravityAccountId:
        typeof obj.antigravityAccountId === "string" || obj.antigravityAccountId === null
          ? obj.antigravityAccountId
          : undefined,
      effort: typeof obj.effort === "string" ? obj.effort : undefined,
      permissionMode: typeof obj.permissionMode === "string" ? obj.permissionMode : undefined,
      pluginRefs,
      filePaths,
      skillNames,
      webhookConfig: parsedWebhook?.success ? parsedWebhook.data : null,
    };
  } catch {
    return null;
  }
}

function proposalFingerprint(raw: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < raw.length; i++) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

export const ScheduledTaskApprovalCard = memo(function ScheduledTaskApprovalCard({
  rawJson,
  className,
}: ScheduledTaskApprovalCardProps) {
  const { t, locale } = useI18n();
  const proposal = useMemo(() => extractProposal(rawJson), [rawJson]);
  const providers = useSessionStore((s) => s.providers);
  const pluginApps = useSessionStore((s) => s.pluginApps);
  const customModels = useSessionStore((s) => s.customModels);
  const piModelMaps = useSessionStore((s) => s.piModelMaps);
  const opencodeModelVariants = useSessionStore((s) => s.opencodeModelVariants);
  const antigravityModelVariants = useSessionStore((s) => s.antigravityModelVariants);
  const confirmedProposalFps = useSessionStore((s) => s.confirmedProposalFps);
  const loadConfirmedProposals = useSessionStore((s) => s.loadConfirmedProposals);
  const confirmProposal = useSessionStore((s) => s.confirmProposal);
  const automations = useSessionStore((s) => s.automations);
  const openSchedCenterEditor = useSessionStore((s) => s.openSchedCenterEditor);
  const setSchedSelected = useSessionStore((s) => s.setSchedSelected);
  const setSchedPageOpen = useSessionStore((s) => s.setSchedPageOpen);

  useEffect(() => {
    void loadConfirmedProposals();
  }, [loadConfirmedProposals]);

  // Inline editable overrides seeded from proposal or active session
  const [schedule, setSchedule] = useState<AutomationSchedule>(
    () => proposal?.schedule ?? { type: "daily", time: "09:00" },
  );
  const [prompt, setPrompt] = useState<string>(() => proposal?.prompt ?? "");
  const [pluginRefs, setPluginRefs] = useState<AutomationPluginRef[]>(
    () => proposal?.pluginRefs ?? [],
  );
  const [webhookConfig, setWebhookConfig] = useState<AutomationWebhookConfig>(() =>
    proposal?.webhookConfig
      ? {
          enabled: Boolean(proposal.webhookConfig.enabled),
          onStatus: proposal.webhookConfig.onStatus ?? "all",
          channelIds: [...(proposal.webhookConfig.channelIds ?? [])],
        }
      : { ...DEFAULT_AUTOMATION_WEBHOOK_CONFIG },
  );
  const [exec, setExec] = useState(() => {
    const st = useSessionStore.getState();
    const sess = st.activeSessionId ? st.getSessionById(st.activeSessionId) : null;
    const providerId = proposal?.providerId ?? sess?.providerId ?? st.providerId ?? "claude-sdk";
    const levels = st.providers.find((p) => p.id === providerId)?.capabilities.thinkingLevels;
    return {
      providerId,
      model: proposal?.model ?? sess?.model ?? st.model ?? "default",
      customModelId:
        proposal?.customModelId !== undefined
          ? proposal.customModelId
          : (sess?.customModelId ?? st.customModelId ?? null),
      antigravityAccountId:
        proposal?.antigravityAccountId !== undefined
          ? proposal.antigravityAccountId
          : (sess?.antigravityAccountId ?? st.antigravityActiveAccountId ?? null),
      effort: coerceEffortValue(proposal?.effort ?? sess?.effort ?? st.effort ?? "default", levels),
      permissionMode:
        proposal?.permissionMode ?? sess?.permissionMode ?? st.permissionMode ?? "acceptEdits",
    };
  });

  useEffect(() => {
    if (!proposal) return;
    setSchedule(proposal.schedule);
    setPrompt(proposal.prompt);
    setPluginRefs(proposal.pluginRefs);
    const st = useSessionStore.getState();
    const sess = st.activeSessionId ? st.getSessionById(st.activeSessionId) : null;
    const providerId = proposal.providerId ?? sess?.providerId ?? st.providerId ?? "claude-sdk";
    const levels = st.providers.find((p) => p.id === providerId)?.capabilities.thinkingLevels;
    setExec({
      providerId,
      model: proposal.model ?? sess?.model ?? st.model ?? "default",
      customModelId:
        proposal.customModelId !== undefined
          ? proposal.customModelId
          : (sess?.customModelId ?? st.customModelId ?? null),
      antigravityAccountId:
        proposal.antigravityAccountId !== undefined
          ? proposal.antigravityAccountId
          : (sess?.antigravityAccountId ?? st.antigravityActiveAccountId ?? null),
      effort: coerceEffortValue(proposal.effort ?? sess?.effort ?? st.effort ?? "default", levels),
      permissionMode:
        proposal.permissionMode ?? sess?.permissionMode ?? st.permissionMode ?? "acceptEdits",
    });
  }, [proposal]);

  const [drawer, setDrawer] = useState<"none" | "sched" | "model" | "plugin">("none");
  const [editingPrompt, setEditingPrompt] = useState(false);
  const [expandedPrompt, setExpandedPrompt] = useState(false);
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [justCreatedTaskId, setJustCreatedTaskId] = useState<string | null>(null);
  const [isCreating, setIsCreating] = useState(false);

  const fingerprint = useMemo(() => proposalFingerprint(rawJson.trim()), [rawJson]);
  const matchedTask = useMemo(() => {
    if (!proposal || proposal.action === "update") return null;
    return (
      automations.find(
        (a) => a.deletedAt == null && a.title === proposal.title && a.prompt === proposal.prompt,
      ) ?? null
    );
  }, [automations, proposal]);

  const persistedConfirmed = confirmedProposalFps.includes(fingerprint);
  const confirmed = justCreatedTaskId != null || persistedConfirmed || matchedTask != null;
  const createdTaskId = justCreatedTaskId ?? matchedTask?.id ?? proposal?.targetTaskId ?? null;

  const nextRunPreview = useMemo(() => {
    const nextAt = computeNextRun(schedule, new Date());
    if (!nextAt) return null;
    return `${fmtClock(nextAt)} (${formatUntil(nextAt)})`;
  }, [schedule]);

  const draftProvider = providers.find((p) => p.id === exec.providerId);
  const draftPermModes = (draftProvider?.capabilities.permissionModes ?? []).filter(
    (m) => m.value !== "plan",
  );

  const availablePlugins = useMemo(
    () =>
      pluginApps.filter(
        (p) =>
          p.enabled &&
          p.approved &&
          (p.capabilities.includes("chat:mention") || p.capabilities.includes("chat:tools")),
      ),
    [pluginApps],
  );

  if (!proposal) {
    return (
      <div
        className={cn(
          "my-2 rounded-xl border border-edge/80 bg-surface-card p-3.5 text-xs text-content-muted shadow-[var(--shadow-card)]",
          className,
        )}
      >
        <div className="mb-1 flex items-center gap-2 font-medium text-warning">
          <IconAlertCircle size={15} />
          <span>{t("automation.card.parseError")}</span>
        </div>
        <pre className="overflow-x-auto rounded border border-edge/40 bg-surface p-2 font-mono text-[11px] text-content-subtle">
          {rawJson}
        </pre>
      </div>
    );
  }

  const handleCopyPrompt = async () => {
    if (!prompt) return;
    try {
      await navigator.clipboard.writeText(prompt);
      setCopiedPrompt(true);
      setTimeout(() => setCopiedPrompt(false), 1800);
    } catch {
      /* ignore */
    }
  };

  const handleConfirm = async () => {
    if (isCreating || confirmed) return;
    setIsCreating(true);
    try {
      const st = useSessionStore.getState();
      const currentSession = st.activeSessionId ? st.getSessionById(st.activeSessionId) : null;
      const projectId =
        proposal.projectId ?? currentSession?.projectId ?? st.activeProjectId ?? st.projects[0]?.id;
      if (!projectId) {
        useToastStore.getState().push({ kind: "error", title: t("automation.needProject") });
        return;
      }

      const saved =
        proposal.action === "update" && proposal.targetTaskId
          ? await st.saveAutomation({
              id: proposal.targetTaskId,
              projectId,
              title: proposal.title,
              prompt: prompt.trim(),
              skillNames: proposal.skillNames,
              filePaths: proposal.filePaths,
              pluginRefs,
              providerId: exec.providerId,
              model: exec.model,
              customModelId: exec.customModelId,
              antigravityAccountId: exec.antigravityAccountId,
              effort: exec.effort,
              permissionMode: exec.permissionMode,
              schedule,
              enabled: true,
              keepRuns: 20,
              webhookConfig: webhookConfig.enabled ? webhookConfig : null,
            })
          : await st.createScheduledTask({
              projectId,
              parentSessionId: currentSession?.kind === "chat" ? currentSession.id : undefined,
              title: proposal.title,
              prompt: prompt.trim(),
              skillNames: proposal.skillNames,
              filePaths: proposal.filePaths,
              pluginRefs,
              providerId: exec.providerId,
              model: exec.model,
              customModelId: exec.customModelId,
              antigravityAccountId: exec.antigravityAccountId,
              effort: exec.effort,
              permissionMode: exec.permissionMode,
              schedule,
              enabled: true,
              keepRuns: 20,
              webhookConfig: webhookConfig.enabled ? webhookConfig : null,
            });

      if (saved) {
        setJustCreatedTaskId(saved.id);
        setDrawer("none");
        setEditingPrompt(false);
        void confirmProposal(fingerprint);
        useToastStore.getState().push({
          kind: "info",
          title: t("automation.card.approved"),
          body: saved.title,
        });
      }
    } catch (err) {
      useToastStore.getState().push({ kind: "error", title: (err as Error).message });
    } finally {
      setIsCreating(false);
    }
  };

  const handleEditInCenter = () => {
    const st = useSessionStore.getState();
    const currentSession = st.activeSessionId ? st.getSessionById(st.activeSessionId) : null;
    openSchedCenterEditor({
      mode: proposal.action === "update" && proposal.targetTaskId ? "edit" : "create",
      taskId: proposal.targetTaskId ?? null,
      draft: {
        title: proposal.title,
        prompt,
        projectId: proposal.projectId ?? currentSession?.projectId ?? st.activeProjectId ?? null,
        parentSessionId: currentSession?.kind === "chat" ? currentSession.id : null,
        providerId: exec.providerId,
        model: exec.model,
        customModelId: exec.customModelId,
        antigravityAccountId: exec.antigravityAccountId,
        effort: exec.effort,
        permissionMode: exec.permissionMode,
        schedule,
        pluginRefs,
        filePaths: proposal.filePaths,
        skillNames: proposal.skillNames,
        webhookConfig: webhookConfig.enabled ? webhookConfig : null,
      },
    });
  };

  return (
    <div
      className={cn(
        "my-2.5 w-full max-w-2xl rounded-2xl border bg-surface-card shadow-[var(--shadow-card)] transition-all",
        confirmed ? "border-success/35" : "border-edge-panel hover:border-accent/40",
        className,
      )}
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-3 border-b border-edge-panel/60 p-3.5 pb-3">
        <div className="flex min-w-0 items-center gap-3">
          <div
            className={cn(
              "flex h-9 w-9 shrink-0 items-center justify-center rounded-xl",
              confirmed ? "bg-success/12 text-success" : "bg-accent/10 text-accent",
            )}
          >
            {confirmed ? <IconCheck size={18} /> : <IconClock size={18} />}
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="text-[11px] font-medium text-content-subtle">
                {t("automation.card.proposalTitle")} ·{" "}
                {proposal.action === "update"
                  ? t("automation.card.actionUpdate")
                  : t("automation.card.actionCreate")}
              </span>
              {proposal.skillNames.length > 0 && (
                <div className="flex items-center gap-1">
                  {proposal.skillNames.map((s) => (
                    <span
                      key={s}
                      className="inline-flex items-center gap-0.5 rounded-md border border-edge/40 bg-surface-muted px-1.5 py-0.5 font-mono text-[10px] text-content-muted"
                    >
                      <IconSparkles size={9} className="text-accent" />/{s}
                    </span>
                  ))}
                </div>
              )}
            </div>
            <h4 className="mt-0.5 truncate text-sm font-semibold tracking-tight text-content">
              {proposal.title}
            </h4>
          </div>
        </div>
        <span
          className={cn(
            "inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[10.5px] font-medium",
            confirmed
              ? "border-success/25 bg-success/10 text-success"
              : "border-warning/25 bg-warning/10 text-warning",
          )}
        >
          <span
            className={cn("h-1.5 w-1.5 rounded-full", confirmed ? "bg-success" : "bg-warning")}
          />
          {confirmed ? t("automation.card.approved") : t("automation.card.pendingApproval")}
        </span>
      </div>

      {/* Inline-editable Body */}
      <div className="space-y-2 p-3.5">
        {/* Schedule row */}
        <div className="flex items-center justify-between gap-2 rounded-xl border border-edge/60 bg-surface px-3 py-2 text-xs">
          <div className="flex min-w-0 items-center gap-2">
            <IconCalendar size={14} className="shrink-0 text-content-subtle" />
            <span className="truncate font-semibold text-content">
              {describeSchedule(schedule)}
            </span>
            {nextRunPreview && (
              <span className="hidden truncate text-[11px] text-content-subtle sm:inline">
                · {t("automation.nextRunIn", { time: nextRunPreview })}
              </span>
            )}
          </div>
          {!confirmed && (
            <button
              type="button"
              onClick={() => setDrawer((d) => (d === "sched" ? "none" : "sched"))}
              className="shrink-0 rounded-md border border-edge bg-surface-card px-2 py-0.5 text-[11px] font-medium text-content-muted hover:border-accent/50 hover:text-accent"
            >
              {t("automation.card.modifySchedule")} ▾
            </button>
          )}
        </div>
        {!confirmed && drawer === "sched" && (
          <div className="rounded-xl border border-dashed border-accent/40 bg-surface-card-well p-2.5">
            <ScheduleEditor schedule={schedule} onChange={setSchedule} />
          </div>
        )}

        {/* Model row */}
        <div className="flex items-center justify-between gap-2 rounded-xl border border-edge/60 bg-surface px-3 py-2 text-xs">
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate font-mono text-[11.5px] font-semibold text-content">
              {draftProvider?.displayName ?? exec.providerId} · {exec.model}
            </span>
            <span className="shrink-0 rounded border border-edge/50 bg-surface-muted px-1.5 py-0.5 text-[10px] text-content-muted">
              {exec.permissionMode}
            </span>
          </div>
          {!confirmed && (
            <button
              type="button"
              onClick={() => setDrawer((d) => (d === "model" ? "none" : "model"))}
              className="shrink-0 rounded-md border border-edge bg-surface-card px-2 py-0.5 text-[11px] font-medium text-content-muted hover:border-accent/50 hover:text-accent"
            >
              {t("automation.card.switchModel")} ▾
            </button>
          )}
        </div>
        {!confirmed && drawer === "model" && (
          <div data-chat-root className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-dashed border-accent/40 bg-surface-card-well p-2.5">
            <div className="composer-minipill" data-compact="0">
              <ModelDropdown
                layout="pill"
                controller={{
                  providerId: exec.providerId,
                  model: exec.model,
                  customModelId: exec.customModelId,
                  effort: exec.effort,
                  onEffortChange: (effort) => setExec((e) => ({ ...e, effort })),
                  antigravityAccountId: exec.antigravityAccountId,
                  onAccountChange: (antigravityAccountId) =>
                    setExec((e) => ({ ...e, antigravityAccountId })),
                  onPick: (customModelId, modelId) =>
                    setExec((e) => {
                      const levels = resolveEffortLevels({
                        providerLevels: draftProvider?.capabilities.thinkingLevels,
                        customModels,
                        customModelId,
                        model: modelId,
                        providerId: e.providerId,
                        piModelMaps,
                        opencodeModelVariants,
                        antigravityModelVariants,
                      });
                      const switching = e.model !== modelId || e.customModelId !== customModelId;
                      return {
                        ...e,
                        customModelId,
                        model: modelId,
                        effort: switching
                          ? defaultEffortForLevels(levels)
                          : coerceEffortValue(e.effort, levels),
                      };
                    }),
                }}
              />
              {draftPermModes.length > 0 && (
                <>
                  <span className="composer-minipill-mid" aria-hidden="true" />
                  <PermissionChip
                    layout="pill"
                    controller={{
                      providerId: exec.providerId,
                      value: exec.permissionMode,
                      onChange: (permissionMode) => setExec((e) => ({ ...e, permissionMode })),
                      modes: draftPermModes,
                    }}
                  />
                </>
              )}
            </div>
            <ProviderDropdown
              controller={{
                providerId: exec.providerId,
                onChange: (nextId) => {
                  const st = useSessionStore.getState();
                  const next = providers.find((p) => p.id === nextId);
                  const efforts = next?.capabilities.thinkingLevels ?? [];
                  const perms = (next?.capabilities.permissionModes ?? []).filter(
                    (m) => m.value !== "plan",
                  );
                  const nextAgyAccount =
                    nextId === "antigravity-acp"
                      ? (exec.antigravityAccountId ?? st.antigravityActiveAccountId ?? null)
                      : exec.antigravityAccountId;
                  setExec((e) => ({
                    ...e,
                    providerId: nextId,
                    model: "default",
                    customModelId: null,
                    antigravityAccountId: nextAgyAccount,
                    effort: coerceEffortValue(e.effort, efforts),
                    permissionMode: perms.some((m) => m.value === e.permissionMode)
                      ? e.permissionMode
                      : perms.some((m) => m.value === "acceptEdits")
                        ? "acceptEdits"
                        : (perms[0]?.value ?? "acceptEdits"),
                  }));
                  if (nextId === "antigravity-acp") {
                    void st.reloadAntigravityAccounts();
                  }
                  void st.ensureProviderModelsLoaded(nextId, nextAgyAccount ?? undefined);
                },
              }}
            />
          </div>
        )}

        {/* Bound @plugins row */}
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-edge/60 bg-surface px-3 py-2 text-xs">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <IconPuzzle size={13} className="shrink-0 text-info" />
            {pluginRefs.length === 0 ? (
              <span className="text-[11px] text-content-subtle">
                {t("automation.card.noPlugins")}
              </span>
            ) : (
              pluginRefs.map((ref) => (
                <span
                  key={pluginRefKey(ref)}
                  className="inline-flex items-center gap-1 rounded-md border border-info/30 bg-info/10 px-1.5 py-0.5 text-[10.5px] font-semibold text-info"
                >
                  {formatPluginRef(ref)}
                  {!confirmed && (
                    <button
                      type="button"
                      onClick={() =>
                        setPluginRefs((prev) =>
                          prev.filter((r) => pluginRefKey(r) !== pluginRefKey(ref)),
                        )
                      }
                      className="rounded-full p-0.5 hover:bg-black/10"
                    >
                      <IconX size={9} />
                    </button>
                  )}
                </span>
              ))
            )}
          </div>
          {!confirmed && availablePlugins.length > 0 && (
            <button
              type="button"
              onClick={() => setDrawer((d) => (d === "plugin" ? "none" : "plugin"))}
              className="shrink-0 rounded-md border border-edge bg-surface-card px-2 py-0.5 text-[11px] font-medium text-content-muted hover:border-info/50 hover:text-info"
            >
              {t("automation.card.addPlugin")}
            </button>
          )}
        </div>
        {!confirmed && drawer === "plugin" && (
          <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-dashed border-info/40 bg-surface-card-well p-2.5">
            <span className="text-[11px] text-content-subtle">
              {t("automation.card.addPluginHint")}
            </span>
            {availablePlugins.map((p) => {
              const prefix = p.mentions?.[0]?.prefix ?? p.id.toLowerCase();
              const ref: AutomationPluginRef = {
                mode: "plugin",
                pluginKey: p.key,
                pluginId: p.id,
                prefix,
                displayName: resolveLoc(p.displayName, locale) || p.id,
              };
              const exists = pluginRefs.some((r) => pluginRefKey(r) === pluginRefKey(ref));
              return (
                <button
                  key={p.key}
                  type="button"
                  disabled={exists}
                  onClick={() => {
                    setPluginRefs((prev) => [...prev, ref]);
                    setDrawer("none");
                  }}
                  className="inline-flex items-center gap-1 rounded-md border border-info/30 bg-info/10 px-2 py-0.5 text-[11px] font-semibold text-info hover:bg-info/20 disabled:opacity-40"
                >
                  <IconPlus size={10} />@{prefix}
                </button>
              );
            })}
          </div>
        )}

        {/* Optional webhook delivery settings (editable before confirm) */}
        {!confirmed ? (
          <AutomationWebhookSection
            value={webhookConfig}
            onChange={setWebhookConfig}
            compact
          />
        ) : webhookConfig.enabled ? (
          <div className="flex items-center gap-2 rounded-xl border border-edge/60 bg-surface px-3 py-2 text-xs text-content-muted">
            <span className="font-medium text-content">{t("automation.webhook.title")}</span>
            <span className="text-[11px] text-content-subtle">
              {webhookConfig.onStatus === "success"
                ? t("automation.webhook.whenSuccess")
                : webhookConfig.onStatus === "failure"
                  ? t("automation.webhook.whenFailure")
                  : t("automation.webhook.whenAll")}
            </span>
          </div>
        ) : null}

        {/* Prompt box */}
        <div className="overflow-hidden rounded-xl border border-edge/55 bg-surface">
          <div className="flex items-center justify-between border-b border-edge/50 bg-surface-card-header px-3 py-1.5">
            <span className="font-mono text-[10.5px] font-medium uppercase tracking-wider text-content-subtle">
              {t("automation.card.taskPrompt")}
            </span>
            <div className="flex items-center gap-2">
              {!confirmed && (
                <button
                  type="button"
                  onClick={() => setEditingPrompt((v) => !v)}
                  className="text-[11px] font-medium text-accent hover:underline"
                >
                  {editingPrompt
                    ? t("automation.card.doneEdit")
                    : t("automation.card.quickEdit")}
                </button>
              )}
              <button
                type="button"
                onClick={() => setExpandedPrompt((v) => !v)}
                className="flex items-center gap-0.5 text-[11px] text-content-subtle hover:text-content"
              >
                <span>
                  {expandedPrompt
                    ? t("automation.card.collapsePrompt")
                    : t("automation.card.expandPrompt")}
                </span>
                {expandedPrompt ? <IconChevronUp size={12} /> : <IconChevronDown size={12} />}
              </button>
              <button
                type="button"
                onClick={handleCopyPrompt}
                title={t("common.copy")}
                className="rounded px-1 py-0.5 text-content-subtle hover:bg-surface-hover hover:text-content"
              >
                {copiedPrompt ? (
                  <IconCheck size={12} className="text-success" />
                ) : (
                  <IconCopy size={12} />
                )}
              </button>
            </div>
          </div>
          {editingPrompt && !confirmed ? (
            <textarea
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              className="min-h-[96px] w-full resize-y bg-surface p-3 font-mono text-[11.5px] leading-relaxed text-content outline-none"
            />
          ) : (
            <div
              className={cn(
                "break-words whitespace-pre-wrap p-3 font-mono text-[11.5px] leading-relaxed text-content select-text",
                !expandedPrompt && "line-clamp-3",
              )}
            >
              {prompt}
            </div>
          )}
        </div>
      </div>

      {/* Footer */}
      <div className="flex items-center justify-between gap-3 border-t border-edge-panel/50 px-3.5 py-2.5">
        <div className="min-w-0 truncate text-[11.5px] text-content-subtle">
          {confirmed ? (
            <span className="inline-flex items-center gap-1.5 font-medium text-success">
              <span className="h-1.5 w-1.5 rounded-full bg-success" />
              {t("automation.card.readyHint")}
            </span>
          ) : (
            t("automation.card.feedbackHint")
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {!confirmed ? (
            <>
              <Button variant="outline" size="sm" onClick={handleEditInCenter}>
                {t("automation.card.editInCenter")}
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={isCreating || !prompt.trim()}
                onClick={() => void handleConfirm()}
                className="gap-1.5"
              >
                <IconCheck size={14} />
                <span>
                  {isCreating
                    ? t("automation.card.creating")
                    : proposal.action === "update"
                      ? t("automation.card.confirmUpdate")
                      : t("automation.card.confirmCreate")}
                </span>
              </Button>
            </>
          ) : createdTaskId ? (
            <Button
              variant="outline"
              size="sm"
              className="gap-1.5"
              onClick={() => {
                setSchedSelected(createdTaskId);
                setSchedPageOpen(true);
              }}
            >
              <span>{t("automation.card.viewInCenter")}</span>
              <IconArrowRight size={13} />
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
});
