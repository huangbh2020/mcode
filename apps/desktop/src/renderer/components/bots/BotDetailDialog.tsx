/**
 * Bot detail workbench dialog: SOUL.md editor, MEMORY.md editor with snapshot
 * history & Undo restore, and Settings (project bindings, provider, pause, delete).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  BotDelegationSummaryItem,
  BotForgottenFact,
  BotMemorySnapshotDetail,
  BotProjectScope,
  BotSkillSummary,
} from "@contracts/bot";
import type { GitWorktreeInfo } from "@contracts/ipc";
import { Dialog, Button, Input, ConfirmDialog } from "@renderer/components/ui/index.js";
import { ComposerToolbar } from "@renderer/components/chat/ComposerToolbar.js";
import { ProviderDropdown } from "@renderer/components/chat/ProviderDropdown.js";
import { openBotWorkspaceInFilesPanel } from "@renderer/lib/activeFilesWorkspace.js";
import { buildWorktreeBucketKey } from "@renderer/lib/botFileWorkspaces.js";
import { WorktreeMergeBackDialog } from "@renderer/components/chat/WorktreeMergeBack.js";
import { cn } from "@renderer/lib/cn.js";
import { normWorktreeKey } from "@renderer/lib/worktree.js";
import {
  IconAlertTriangle,
  IconArrowRight,
  IconArrowLeft,
  IconBrain,
  IconClock,
  IconEye,
  IconFileText,
  IconFolderOpen,
  IconGitFork,
  IconGitMerge,
  IconListCheck,
  IconLoader2,
  IconPlayerStop,
  IconPlugConnected,
  IconRotateClockwise,
  IconSettings,
  IconShieldCheck,
  IconShieldLock,
  IconTrash,
  IconUpload,
  IconX,
} from "@renderer/lib/icons.js";
import { api } from "@renderer/lib/api.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { useBotStore } from "@renderer/stores/botStore.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { useToastStore } from "@renderer/stores/toastStore.js";
import { formatFullTime } from "@renderer/lib/time.js";
import {
  coerceEffortValue,
  defaultEffortForLevels,
  resolveEffortLevels,
} from "@renderer/lib/thinkingLevels.js";
import {
  BotAvatarView,
  cropAvatarImageFile,
} from "./BotAvatarView.js";
import {
  BotAvatarPresetGrid,
  presetAvatarToDataUrl,
  type BotAvatarPreset,
} from "./botAvatarPresets.js";
import { BotInspectPanel } from "./BotInspectPanel.js";
import { BotItemsPanel } from "./BotItemsPanel.js";
import { BotChannelsPanel } from "./BotChannelsPanel.js";
import { BotRoutinesPanel } from "./BotRoutinesPanel.js";
import { useWorkerEngineLabel } from "./workerModelLabel.js";
import {
  collectBotWorkerSessions,
  getSessionPendingAttention,
} from "./botPendingAttention.js";
import type { Session } from "@contracts/session";

function WorkerRowBadge({ session }: { session: Session }) {
  const engine = useWorkerEngineLabel({
    workerSessionId: session.id,
    providerId: session.providerId,
    model:
      session.model && session.model !== "default"
        ? session.model
        : session.contextSnapshot?.model,
    customModelId: session.customModelId,
    antigravityAccountId: session.antigravityAccountId,
  });
  if (!engine.combined) return null;
  return (
    <span className="shrink-0 rounded bg-accent/10 px-1.5 py-0.5 text-[10px] font-medium text-accent/90">
      {engine.combined}
    </span>
  );
}

const MAX_CONCURRENT_WORKERS_DISPLAY = 5;

function computeSimpleLineDiff(before: string, after: string): Array<{ kind: "same" | "add" | "del"; text: string }> {
  const a = before.split(/\r?\n/);
  const b = after.split(/\r?\n/);
  const aSet = new Set(a);
  const bSet = new Set(b);
  const out: Array<{ kind: "same" | "add" | "del"; text: string }> = [];
  for (const line of a) {
    if (!bSet.has(line)) out.push({ kind: "del", text: line });
    else out.push({ kind: "same", text: line });
  }
  for (const line of b) {
    if (!aSet.has(line)) out.push({ kind: "add", text: line });
  }
  return out;
}

function snapshotReasonKey(reason: string):
  | "bots.detail.snapshotReasonBotEdit"
  | "bots.detail.snapshotReasonManual"
  | "bots.detail.snapshotReasonForget"
  | "bots.detail.snapshotReasonRestore"
  | "bots.detail.snapshotReasonReaddGuard"
  | "bots.detail.snapshotReasonTidyGuard" {
  switch (reason) {
    case "bot-edit":
      return "bots.detail.snapshotReasonBotEdit";
    case "forget":
      return "bots.detail.snapshotReasonForget";
    case "restore":
      return "bots.detail.snapshotReasonRestore";
    case "readd-guard":
      return "bots.detail.snapshotReasonReaddGuard";
    case "tidy-guard":
      return "bots.detail.snapshotReasonTidyGuard";
    default:
      return "bots.detail.snapshotReasonManual";
  }
}

export function BotDetailDialog() {
  const botId = useBotStore((s) => s.activeDetailBotId);
  if (!botId) return null;
  return <BotDetailDialogContent key={botId} botId={botId} />;
}

function BotDetailDialogContent({ botId }: { botId: string }) {
  const { t } = useI18n();
  const tab = useBotStore((s) => s.detailTab);
  const setDetailTab = useBotStore((s) => s.setDetailTab);
  const closeBotDetail = useBotStore((s) => s.closeBotDetail);
  const bots = useBotStore((s) => s.bots);
  const homeFilesByBot = useBotStore((s) => s.homeFilesByBot);
  const sessionsByBot = useBotStore((s) => s.sessionsByBot);
  const needsYouCounts = useBotStore((s) => s.needsYouCounts);
  const saveHomeFile = useBotStore((s) => s.saveHomeFile);
  const restoreMemory = useBotStore((s) => s.restoreMemory);
  const updateBot = useBotStore((s) => s.updateBot);
  const deleteBot = useBotStore((s) => s.deleteBot);
  const stopWorker = useBotStore((s) => s.stopWorker);
  const stopDelegation = useBotStore((s) => s.stopDelegation);
  const openBotWorkerTab = useBotStore((s) => s.openBotWorkerTab);
  const loadBotSessions = useBotStore((s) => s.loadBotSessions);
  const filesRevision = useBotStore((s) => s.filesRevisionByBot[botId] ?? 0);

  const projects = useSessionStore((s) => s.projects);
  const providers = useSessionStore((s) => s.providers);
  const customModels = useSessionStore((s) => s.customModels);
  const piModelMaps = useSessionStore((s) => s.piModelMaps);
  const opencodeModelVariants = useSessionStore((s) => s.opencodeModelVariants);
  const antigravityModelVariants = useSessionStore((s) => s.antigravityModelVariants);
  const antigravityModelsByAccount = useSessionStore((s) => s.antigravityModelsByAccount);
  const antigravityAccounts = useSessionStore((s) => s.antigravityAccounts);
  const antigravityAccountsLoaded = useSessionStore((s) => s.antigravityAccountsLoaded);
  const reloadAntigravityAccounts = useSessionStore((s) => s.reloadAntigravityAccounts);
  const antigravityActiveAccountId = useSessionStore((s) => s.antigravityActiveAccountId);
  const runningBySession = useSessionStore((s) => s.runningBySession);
  const orchWorkersById = useSessionStore((s) => s.orchWorkersById);
  const pendingApprovals = useSessionStore((s) => s.pendingApprovals);
  const pendingPlanApprovalBySession = useSessionStore((s) => s.pendingPlanApprovalBySession);
  const pendingQuestionBySession = useSessionStore((s) => s.pendingQuestionBySession);
  const worktreeInfoByRepo = useSessionStore((s) => s.worktreeInfoByRepo);
  const gitChangeVersionByRepo = useSessionStore((s) => s.gitChangeVersionByRepo);
  const ensureWorktreeInfo = useSessionStore((s) => s.ensureWorktreeInfo);
  const openTab = useSessionStore((s) => s.openTab);

  const bot = useMemo(() => bots.find((b) => b.id === botId) ?? null, [bots, botId]);
  const files = homeFilesByBot[botId];
  const botSessions = sessionsByBot[botId];
  const workerSessions = useMemo(
    () =>
      Array.from(collectBotWorkerSessions(botId, sessionsByBot, orchWorkersById).values()).sort(
        (a, b) => (b.updatedAt ?? b.createdAt) - (a.updatedAt ?? a.createdAt),
      ),
    [botId, sessionsByBot, orchWorkersById],
  );
  const workerPendingCount = useMemo(() => {
    let n = 0;
    for (const w of workerSessions) {
      const att = getSessionPendingAttention(
        w.id,
        pendingApprovals,
        pendingPlanApprovalBySession,
        pendingQuestionBySession,
      );
      if (att) n += att.count;
    }
    return n;
  }, [workerSessions, pendingApprovals, pendingPlanApprovalBySession, pendingQuestionBySession]);
  const projectById = useMemo(() => {
    const map = new Map<string, (typeof projects)[number]>();
    for (const p of projects) map.set(p.id, p);
    return map;
  }, [projects]);
  const workerRepoPaths = useMemo(() => {
    const seen = new Set<string>();
    for (const w of workerSessions) {
      if (w.envMode === "worktree" && w.worktreePath) {
        const path = projectById.get(w.projectId)?.path;
        if (path) seen.add(path);
      }
    }
    return Array.from(seen);
  }, [workerSessions, projectById]);
  const needsYouCount = botId ? (needsYouCounts[botId] ?? 0) : 0;
  const activeProjects = useMemo(() => projects.filter((p) => !p.archived), [projects]);

  const [soulDraft, setSoulDraft] = useState("");
  const [memoryDraft, setMemoryDraft] = useState("");
  const [savingFile, setSavingFile] = useState(false);

  // P1 transparency state
  const [delegations, setDelegations] = useState<BotDelegationSummaryItem[]>([]);
  const [skills, setSkills] = useState<BotSkillSummary[]>([]);
  const [blocklist, setBlocklist] = useState<BotForgottenFact[]>([]);
  const [activeTopic, setActiveTopic] = useState<{ fileName: string; content: string; original: string } | null>(null);
  const [savingTopic, setSavingTopic] = useState(false);
  const [diffSnapshot, setDiffSnapshot] = useState<BotMemorySnapshotDetail | null>(null);

  // Settings form state
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [folderGroup, setFolderGroup] = useState("");
  const [avatarIcon, setAvatarIcon] = useState("robot");
  const [avatarColor, setAvatarColor] = useState("#6366f1");
  const [avatarImageUrl, setAvatarImageUrl] = useState("");
  const [selectedPresetId, setSelectedPresetId] = useState<string | null>(null);
  const [loadingPresetId, setLoadingPresetId] = useState<string | null>(null);
  const [projectScope, setProjectScope] = useState<BotProjectScope>("bound");
  const [defaultProjectId, setDefaultProjectId] = useState("");
  const [allowedProjectIds, setAllowedProjectIds] = useState<string[]>([]);
  const [providerId, setProviderId] = useState("claude-sdk");
  const [model, setModel] = useState("default");
  const [customModelId, setCustomModelId] = useState<string | null>(null);
  const [antigravityAccountId, setAntigravityAccountId] = useState<string | null>(null);
  const [staleAgyAccountId, setStaleAgyAccountId] = useState<string | null>(null);
  const warnedStaleAgyRef = useRef<string | null>(null);
  const [effort, setEffort] = useState("default");
  const [permissionMode, setPermissionMode] = useState("default");
  const [itemsStaleDays, setItemsStaleDays] = useState(5);
  const [paused, setPaused] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const avatarInputRef = useRef<HTMLInputElement>(null);
  const descInputRef = useRef<HTMLTextAreaElement>(null);

  const customGroups = useBotStore((s) => s.customGroups);
  const addGroup = useBotStore((s) => s.addGroup);
  const allGroups = useMemo(() => {
    const set = new Set<string>(customGroups);
    for (const b of bots) {
      if (b.folderGroup) set.add(b.folderGroup);
    }
    return Array.from(set);
  }, [customGroups, bots]);

  const selectedProviderInfo = useMemo(
    () => providers.find((p) => p.id === providerId) ?? null,
    [providers, providerId],
  );
  const effectivePermModes = useMemo(
    () =>
      (selectedProviderInfo?.capabilities.permissionModes ?? []).filter(
        (m) => m.value !== "plan",
      ),
    [selectedProviderInfo],
  );

  const switchProvider = useCallback((nextId: string) => {
    const st = useSessionStore.getState();
    const nextProv = st.providers.find((p) => p.id === nextId);
    const nextPerms = (nextProv?.capabilities.permissionModes ?? []).filter(
      (m) => m.value !== "plan",
    );
    const remembered = st.lastModelByProvider[nextId];
    const nextModel = remembered?.model ?? "default";
    const nextCustomId = nextId === "claude-sdk" ? (remembered?.customModelId ?? null) : null;
    const nextAgyAccount =
      nextId === "antigravity-acp" ? (st.antigravityActiveAccountId ?? null) : null;
    const agyAccKey = nextAgyAccount ?? st.antigravityActiveAccountId ?? "default";
    const agyVariants =
      nextId === "antigravity-acp"
        ? (st.antigravityModelsByAccount[agyAccKey]?.variants ?? st.antigravityModelVariants)
        : st.antigravityModelVariants;
    const levels = resolveEffortLevels({
      providerLevels: nextProv?.capabilities.thinkingLevels,
      customModels: st.customModels,
      customModelId: nextCustomId,
      model: nextModel,
      providerId: nextId,
      piModelMaps: st.piModelMaps,
      opencodeModelVariants: st.opencodeModelVariants,
      antigravityModelVariants: agyVariants,
    });
    setProviderId(nextId);
    setModel(nextModel);
    setCustomModelId(nextCustomId);
    setAntigravityAccountId(nextAgyAccount);
    setStaleAgyAccountId(null);
    setEffort(coerceEffortValue(remembered?.effort ?? "default", levels));
    setPermissionMode((cur) => {
      if (cur !== "plan" && nextPerms.some((m) => m.value === cur)) return cur;
      if (nextPerms.some((m) => m.value === "bypassPermissions")) return "bypassPermissions";
      if (nextPerms.some((m) => m.value === "full-access")) return "full-access";
      return nextPerms[0]?.value ?? "bypassPermissions";
    });
  }, []);

  const [deleteFolder, setDeleteFolder] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [mergeTarget, setMergeTarget] = useState<{
    sessionId: string;
    repoPath: string;
    worktreePath: string;
  } | null>(null);
  const mergeMutatedRef = useRef(false);

  useEffect(() => {
    if (files) {
      setSoulDraft(files.soul);
      setMemoryDraft(files.memory);
    }
  }, [files]);

  useEffect(() => {
    if (!bot) return;
    setName(bot.name);
    setDescription(bot.description);
    setFolderGroup(bot.folderGroup ?? "");
    setAvatarIcon(bot.avatar.icon);
    setAvatarColor(bot.avatar.color);
    setAvatarImageUrl(bot.avatar.imageUrl ?? "");
    setSelectedPresetId(null);
    setLoadingPresetId(null);
    setProjectScope(bot.projectScope);
    setDefaultProjectId(bot.defaultProjectId ?? "");
    setAllowedProjectIds(bot.allowedProjectIds);
    setProviderId(bot.providerId);
    setModel(bot.model || "default");
    setCustomModelId(bot.customModelId ?? null);
    const agyState = useSessionStore.getState();
    const rawAgyAccount = bot.antigravityAccountId ?? null;
    const isStaleAgy =
      Boolean(rawAgyAccount) &&
      agyState.antigravityAccountsLoaded &&
      agyState.antigravityAccounts.length > 0 &&
      rawAgyAccount !== "default" &&
      !agyState.antigravityAccounts.some((a) => a.id === rawAgyAccount);
    setAntigravityAccountId(isStaleAgy ? null : rawAgyAccount);
    setStaleAgyAccountId(isStaleAgy ? rawAgyAccount : null);
    setEffort(bot.effort || "default");
    setPermissionMode(bot.permissionMode);
    setItemsStaleDays(bot.prefs.itemsStaleDays ?? 5);
    setPaused(bot.paused);
    setDeleteFolder(false);
  }, [bot]);

  useEffect(() => {
    if (!antigravityAccountsLoaded) {
      void reloadAntigravityAccounts();
    }
  }, [antigravityAccountsLoaded, reloadAntigravityAccounts]);

  // Detect stale/deleted `bot.antigravityAccountId` after accounts load (without
  // resetting unrelated unsaved fields) and clear it so saving never writes a
  // dangling ID back to SQLite.
  useEffect(() => {
    const rawAgyAccount = bot?.antigravityAccountId?.trim() || null;
    if (!bot || !rawAgyAccount || rawAgyAccount === "default") {
      setStaleAgyAccountId(null);
      warnedStaleAgyRef.current = null;
      return;
    }
    if (!antigravityAccountsLoaded || antigravityAccounts.length === 0) return;
    if (antigravityAccounts.some((a) => a.id === rawAgyAccount)) {
      setStaleAgyAccountId(null);
      warnedStaleAgyRef.current = null;
      return;
    }
    setAntigravityAccountId((cur) => (cur === rawAgyAccount ? null : cur));
    setStaleAgyAccountId(rawAgyAccount);
    const warnKey = `${bot.id}:${rawAgyAccount}`;
    if (warnedStaleAgyRef.current !== warnKey) {
      warnedStaleAgyRef.current = warnKey;
      useToastStore.getState().push({
        kind: "warning",
        title: t("bots.detail.staleAgyAccountToast"),
        dedupKey: `bot-stale-agy:${warnKey}`,
      });
    }
  }, [bot, antigravityAccountsLoaded, antigravityAccounts, t]);

  useEffect(() => {
    if (tab !== "settings") return;
    const el = descInputRef.current;
    if (!el) return;
    el.style.height = "auto";
    const nextHeight = Math.min(240, Math.max(96, el.scrollHeight));
    el.style.height = `${nextHeight}px`;
  }, [description, tab, botId]);

  // Re-fetch delegations whenever the workers tab is open or the bot's session
  // list refreshes (driven by the global `useClaudeEvents` → `botStore.handleBotEvent`
  // debounced listener, avoiding a duplicate IPC listener here).
  useEffect(() => {
    if (tab !== "workers") return;
    let cancelled = false;
    void api.bot
      .listDelegations({ id: botId })
      .then((r) => {
        if (!cancelled) setDelegations(r.delegations);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [botId, tab, filesRevision, botSessions]);

  // Lazy per-repo worktree probe: runs only while this dialog is open on the
  // Workers tab and shares `sessionStore.worktreeInfoByRepo` with StreamSidebar.
  useEffect(() => {
    if (tab !== "workers" || workerRepoPaths.length === 0) return;
    for (const repoPath of workerRepoPaths) {
      void ensureWorktreeInfo(repoPath);
    }
  }, [tab, workerRepoPaths, gitChangeVersionByRepo, ensureWorktreeInfo]);

  useEffect(() => {
    if (tab === "soul") {
      let cancelled = false;
      void api.bot
        .listSkills({ id: botId })
        .then((r) => {
          if (!cancelled) setSkills(r.skills);
        })
        .catch(() => {});
      return () => {
        cancelled = true;
      };
    } else if (tab === "memory") {
      let cancelled = false;
      void api.bot
        .listBlocklist({ id: botId })
        .then((r) => {
          if (!cancelled) setBlocklist(r.facts);
        })
        .catch(() => {});
      return () => {
        cancelled = true;
      };
    }
  }, [botId, tab, filesRevision]);

  if (!bot) return null;

  const handleSaveFile = async (which: "soul" | "memory") => {
    setSavingFile(true);
    try {
      await saveHomeFile(bot.id, which, which === "soul" ? soulDraft : memoryDraft);
      useToastStore.getState().push({ kind: "info", title: t("bots.detail.savedToast") });
    } catch (err) {
      useToastStore.getState().push({
        kind: "error",
        title: t("bots.detail.saveFailedToast", { error: (err as Error).message }),
      });
    } finally {
      setSavingFile(false);
    }
  };

  const handleRestoreSnapshot = async (snapshotId: string) => {
    try {
      await restoreMemory(bot.id, snapshotId);
      useToastStore.getState().push({ kind: "info", title: t("bots.detail.restoredToast") });
    } catch (err) {
      useToastStore.getState().push({
        kind: "error",
        title: t("bots.detail.saveFailedToast", { error: (err as Error).message }),
      });
    }
  };

  const handleSaveSettings = async () => {
    if (!name.trim()) return;
    setSavingSettings(true);
    try {
      const nextGroup = folderGroup.trim() || null;
      if (nextGroup) addGroup(nextGroup);
      const safeAntigravityAccountId =
        antigravityAccountId &&
        antigravityAccountId !== "default" &&
        antigravityAccountsLoaded &&
        antigravityAccounts.length > 0 &&
        !antigravityAccounts.some((a) => a.id === antigravityAccountId)
          ? null
          : antigravityAccountId;
      await updateBot({
        id: bot.id,
        name: name.trim(),
        description: description.trim(),
        folderGroup: nextGroup,
        avatar: {
          icon: avatarIcon,
          color: avatarColor,
          imageUrl: avatarImageUrl || null,
        },
        projectScope,
        defaultProjectId: defaultProjectId || null,
        allowedProjectIds: projectScope === "selected" ? allowedProjectIds : [],
        providerId,
        model,
        effort,
        customModelId,
        antigravityAccountId: safeAntigravityAccountId,
        permissionMode,
        paused,
        prefs: { itemsStaleDays: Math.min(60, Math.max(1, Math.round(itemsStaleDays) || 5)) },
      });
      setStaleAgyAccountId(null);
      useToastStore.getState().push({ kind: "info", title: t("bots.detail.savedToast") });
    } catch (err) {
      useToastStore.getState().push({
        kind: "error",
        title: t("bots.detail.saveFailedToast", { error: (err as Error).message }),
      });
    } finally {
      setSavingSettings(false);
    }
  };

  const handleSelectPresetAvatar = async (preset: BotAvatarPreset) => {
    setLoadingPresetId(preset.id);
    try {
      const dataUrl = await presetAvatarToDataUrl(preset);
      setAvatarImageUrl(dataUrl);
      setAvatarColor(preset.color);
      setSelectedPresetId(preset.id);
    } catch (err) {
      useToastStore.getState().push({
        kind: "error",
        title: t("bots.avatar.presetLoadFailed", { error: (err as Error).message }),
      });
    } finally {
      setLoadingPresetId((cur) => (cur === preset.id ? null : cur));
    }
  };

  const handleUploadAvatar = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      const dataUrl = await cropAvatarImageFile(file);
      setAvatarImageUrl(dataUrl);
      setSelectedPresetId(null);
    } catch (err) {
      useToastStore.getState().push({
        kind: "error",
        title: t("bots.avatar.uploadFailed", { error: (err as Error).message }),
      });
    }
  };

  const handleDelete = async () => {
    const botName = bot.name;
    await deleteBot(bot.id, deleteFolder);
    setConfirmDeleteOpen(false);
    useToastStore.getState().push({
      kind: "info",
      title: t("bots.detail.deletedToast", { name: botName }),
    });
  };

  const toggleAllowedProject = (projectId: string) => {
    setAllowedProjectIds((cur) =>
      cur.includes(projectId) ? cur.filter((id) => id !== projectId) : [...cur, projectId],
    );
  };

  return (
    <>
      <Dialog.Root open={!!botId} onOpenChange={(next) => { if (!next) closeBotDetail(); }}>
        <Dialog.Portal>
          <Dialog.Backdrop />
          <Dialog.Popup className="flex h-[700px] max-h-[88dvh] w-[920px] max-w-[96vw] flex-col p-3.5 sm:max-w-[94vw] sm:p-5">
            {/* Header */}
            <div className="flex items-center justify-between gap-3 border-b border-edge pb-3">
              <div className="flex min-w-0 items-center gap-2.5">
                <BotAvatarView avatar={bot.avatar} name={bot.name} size={32} radius={10} />
                <div className="min-w-0">
                  <Dialog.Title className="truncate text-sm font-semibold text-content">
                    {bot.name}
                  </Dialog.Title>
                  {files?.homeDir && (
                    <div className="flex items-center gap-1.5 text-[11px] text-content-subtle">
                      <span className="truncate font-mono">{files.homeDir}</span>
                      <button
                        type="button"
                        onClick={() => void api.shell.openPath({ path: files.homeDir })}
                        className="inline-flex shrink-0 items-center gap-0.5 text-accent hover:underline"
                        title={t("bots.openFolder")}
                      >
                        <IconFolderOpen size={12} />
                      </button>
                    </div>
                  )}
                </div>
              </div>
              <Dialog.Close />
            </div>

            {/* Tabs — single-line grouped navigation (never wraps onto two rows) */}
            <div className="no-scrollbar mt-3 flex flex-nowrap items-center gap-0.5 overflow-x-auto border-b border-edge">
              {(
                [
                  { id: "items", labelKey: "bots.detail.tabItems", titleKey: "bots.detail.tabItems", Icon: IconListCheck, badge: needsYouCount, sepBefore: false },
                  { id: "workers", labelKey: "bots.detail.tabWorkers", titleKey: "bots.detail.tabWorkers", Icon: IconGitFork, badge: workerSessions.length, sepBefore: false },
                  { id: "channels", labelKey: "bots.detail.tabChannels", titleKey: "bots.detail.tabChannels", Icon: IconPlugConnected, badge: bot.channels.length, sepBefore: true },
                  { id: "routines", labelKey: "bots.overview.routinesShort", titleKey: "bots.detail.tabRoutines", Icon: IconClock, badge: 0, sepBefore: false },
                  { id: "soul", labelKey: "bots.contact.soulShort", titleKey: "bots.detail.tabSoul", Icon: IconFileText, badge: 0, sepBefore: true },
                  { id: "memory", labelKey: "bots.contact.memoryShort", titleKey: "bots.detail.tabMemory", Icon: IconBrain, badge: 0, sepBefore: false },
                  { id: "inspect", labelKey: "bots.detail.tabInspect", titleKey: "bots.detail.tabInspect", Icon: IconEye, badge: 0, sepBefore: false },
                  { id: "settings", labelKey: "bots.overview.openSettings", titleKey: "bots.detail.tabSettings", Icon: IconSettings, badge: 0, sepBefore: true },
                ] as const
              ).map(({ id, labelKey, titleKey, Icon, badge, sepBefore }) => (
                <div key={id} className="flex shrink-0 items-center">
                  {sepBefore && (
                    <span aria-hidden className="mx-1.5 h-3.5 w-px shrink-0 bg-edge/80" />
                  )}
                  <button
                    type="button"
                    title={t(titleKey)}
                    onClick={() => setDetailTab(id)}
                    className={cn(
                      "relative inline-flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-t-md px-2.5 text-xs font-medium transition-colors",
                      tab === id
                        ? "font-semibold text-accent-strong dark:text-accent"
                        : "text-content-muted hover:bg-surface-hover/70 hover:text-content",
                    )}
                  >
                    <Icon size={13.5} className="shrink-0" />
                    <span>{t(labelKey)}</span>
                    {badge > 0 && (
                      <span
                        className={cn(
                          "rounded-full px-1.5 text-[10px] font-semibold leading-4 tabular-nums",
                          id === "items" || (id === "workers" && workerPendingCount > 0)
                            ? "bg-amber-500/20 text-amber-500"
                            : "bg-surface-muted text-content-subtle",
                        )}
                      >
                        {id === "workers" && workerPendingCount > 0 ? workerPendingCount : badge}
                      </span>
                    )}
                    {tab === id && (
                      <span
                        aria-hidden
                        className="pointer-events-none absolute inset-x-2 -bottom-px h-[2px] rounded-full bg-accent"
                      />
                    )}
                  </button>
                </div>
              ))}
            </div>

            {/* Body */}
            <div className="mt-3 min-h-0 flex-1 overflow-y-auto">
              {tab === "items" && <BotItemsPanel botId={bot.id} />}
              {tab === "channels" && <BotChannelsPanel bot={bot} />}
              {tab === "routines" && <BotRoutinesPanel bot={bot} />}

              {tab === "workers" && (
                <div className="space-y-4 pr-1">
                  {/* Active concurrency header */}
                  <div className="flex items-center justify-between text-[11px] text-content-subtle">
                    <span className="font-medium text-content-muted">Workers</span>
                    <span className="rounded bg-surface-muted px-2 py-0.5 font-mono">
                      {t("bots.detail.workersQuota", {
                        active: workerSessions.filter((w) => runningBySession[w.id]).length,
                        max: MAX_CONCURRENT_WORKERS_DISPLAY,
                      })}
                    </span>
                  </div>
                  <div className="space-y-2">
                  {workerSessions.length === 0 ? (
                    <div className="flex h-28 items-center justify-center rounded-md border border-dashed border-edge p-6 text-center text-xs text-content-subtle">
                      {t("bots.workers.empty")}
                    </div>
                  ) : (
                    workerSessions.map((w) => {
                      const running = !!runningBySession[w.id];
                      const pendingAtt = getSessionPendingAttention(
                        w.id,
                        pendingApprovals,
                        pendingPlanApprovalBySession,
                        pendingQuestionBySession,
                      );
                      const proj = projectById.get(w.projectId);
                      const projName = proj?.name ?? w.projectId;
                      const repoPath = proj?.path ?? null;
                      const fileCount = w.turnFiles?.length ?? 0;
                      const isLocalMode = !(w.envMode === "worktree" && w.worktreePath);
                      const wtList = repoPath ? worktreeInfoByRepo[repoPath]?.worktrees : undefined;
                      const wtInfo: GitWorktreeInfo | null =
                        !isLocalMode && w.worktreePath && wtList
                          ? (wtList.find(
                              (x) => normWorktreeKey(x.path) === normWorktreeKey(w.worktreePath!),
                            ) ?? null)
                          : null;
                      const wtStatus: "missing" | "dirty" | "merged" | "unmerged" | null = wtInfo
                        ? wtInfo.missing
                          ? "missing"
                          : wtInfo.dirty
                            ? "dirty"
                            : wtInfo.merged
                              ? "merged"
                              : "unmerged"
                        : null;
                      const canShowMerge =
                        !isLocalMode &&
                        !!repoPath &&
                        !!w.worktreePath &&
                        (wtStatus === "dirty" || wtStatus === "unmerged");
                      return (
                        <div
                          key={w.id}
                          className={cn(
                            "flex items-center justify-between gap-3 rounded-md border p-3",
                            pendingAtt
                              ? "border-amber-500/50 bg-amber-500/[0.06]"
                              : "border-edge bg-surface-muted/30",
                          )}
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              {pendingAtt ? (
                                <IconShieldLock size={13} className="shrink-0 animate-pulse text-amber-500" />
                              ) : running ? (
                                <IconLoader2 size={13} className="shrink-0 animate-spin text-accent" />
                              ) : (
                                <IconGitFork size={13} className="shrink-0 text-emerald-500" />
                              )}
                              <span className="truncate text-xs font-medium text-content">{w.title}</span>
                              <WorkerRowBadge session={w} />
                              <span
                                className={cn(
                                  "shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium",
                                  isLocalMode
                                    ? "bg-amber-500/15 text-amber-500"
                                    : "bg-emerald-500/15 text-emerald-500",
                                )}
                                title={
                                  isLocalMode
                                    ? t("bots.detail.workerModeLocalTip")
                                    : (wtInfo?.branch || w.worktreePath || undefined)
                                }
                              >
                                {isLocalMode
                                  ? t("bots.detail.workerModeLocal")
                                  : t("bots.detail.workerModeWorktree")}
                              </span>
                              {wtStatus === "dirty" && (
                                <span className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-500">
                                  {t("bots.workers.wtDirty")}
                                </span>
                              )}
                              {wtStatus === "unmerged" && (
                                <span className="shrink-0 rounded bg-accent/15 px-1.5 py-0.5 text-[10px] font-medium text-accent">
                                  {t("bots.workers.wtUnmerged")}
                                </span>
                              )}
                              {wtStatus === "merged" && (
                                <span className="shrink-0 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-500">
                                  {t("bots.workers.wtMerged")}
                                </span>
                              )}
                              {wtStatus === "missing" && (
                                <span className="shrink-0 rounded bg-danger/15 px-1.5 py-0.5 text-[10px] font-medium text-danger">
                                  {t("bots.workers.wtMissing")}
                                </span>
                              )}
                              {pendingAtt ? (
                                <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-medium text-amber-500">
                                  {t("bots.approval.workerRowBadge")}
                                </span>
                              ) : (
                                running && (
                                  <span className="rounded bg-accent/15 px-1.5 py-0.5 text-[10px] text-accent">
                                    {t("bots.workers.running")}
                                  </span>
                                )
                              )}
                            </div>
                            <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-content-subtle">
                              <span>{projName}</span>
                              {w.worktreePath && (
                                <span className="max-w-[260px] truncate font-mono">{w.worktreePath}</span>
                              )}
                              {fileCount > 0 && (
                                <span>{t("bots.workers.filesChanged", { n: fileCount })}</span>
                              )}
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            {running && (
                              <Button
                                variant="danger"
                                size="sm"
                                onClick={() => {
                                  void stopWorker(bot.id, w.id).then(() =>
                                    useToastStore
                                      .getState()
                                      .push({ kind: "info", title: t("bots.workers.stoppedToast") }),
                                  );
                                }}
                              >
                                <IconPlayerStop size={11} />
                                {t("bots.workers.stop")}
                              </Button>
                            )}
                            {canShowMerge && (
                              <Button
                                variant="outline"
                                size="sm"
                                disabled={running}
                                title={running ? t("bots.workers.mergeRunningTip") : undefined}
                                onClick={() => {
                                  mergeMutatedRef.current = false;
                                  setMergeTarget({
                                    sessionId: w.id,
                                    repoPath,
                                    worktreePath: w.worktreePath!,
                                  });
                                }}
                              >
                                <IconGitMerge size={12} />
                                {t("bots.workers.merge")}
                              </Button>
                            )}
                            {!isLocalMode && w.worktreePath && (
                              <Button
                                variant="outline"
                                size="sm"
                                title={t("ide.files.workspace.openWorktreeFiles")}
                                aria-label={t("ide.files.workspace.openWorktreeFiles")}
                                onClick={() => {
                                  const s = useSessionStore.getState();
                                  const cur = s.activeSessionId ? s.getSessionById(s.activeSessionId) : null;
                                  const wtId = buildWorktreeBucketKey(w.worktreePath!);
                                  closeBotDetail();
                                  if (cur?.kind === "bot" && cur.botId === bot.id) {
                                    openBotWorkspaceInFilesPanel(bot.id, wtId);
                                  } else {
                                    s.setBotFileWorkspace(bot.id, wtId);
                                    void useBotStore
                                      .getState()
                                      .openBotLastChat(bot.id)
                                      .then(() => {
                                        openBotWorkspaceInFilesPanel(bot.id, wtId);
                                      });
                                  }
                                }}
                              >
                                <IconFolderOpen size={12} />
                              </Button>
                            )}
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => {
                                closeBotDetail();
                                void openBotWorkerTab(bot.id, w.id, {
                                  originSessionId: w.parentSessionId,
                                });
                              }}
                            >
                              {t("bots.workers.openSession")}
                            </Button>
                          </div>
                        </div>
                      );
                    })
                  )}
                  </div>

                  {/* Peer Bot Delegations */}
                  <div className="border-t border-edge pt-3">
                    <h4 className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-content-subtle">
                      {t("bots.detail.delegationsTitle")} ({delegations.length})
                    </h4>
                    {delegations.length === 0 ? (
                      <p className="text-xs text-content-subtle">{t("bots.detail.delegationsEmpty")}</p>
                    ) : (
                      <div className="space-y-1.5">
                        {delegations.map((d) => (
                          <div
                            key={`${d.direction}-${d.delegationSessionId}`}
                            className="flex items-center justify-between gap-2 rounded-md border border-edge bg-surface-muted/30 px-3 py-2 text-xs"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                {d.direction === "outgoing" ? (
                                  <IconArrowRight size={12} className="shrink-0 text-accent" />
                                ) : (
                                  <IconArrowLeft size={12} className="shrink-0 text-sky-400" />
                                )}
                                <span className="truncate font-medium text-content">{d.title}</span>
                                <span className="shrink-0 rounded bg-surface-muted px-1.5 py-0.5 text-[10px] text-content-subtle">
                                  {d.direction === "outgoing"
                                    ? t("bots.detail.delegationOutgoing", { name: d.targetBotName })
                                    : t("bots.detail.delegationIncoming", { name: d.callerBotName ?? "Bot" })}
                                </span>
                                {d.running && (
                                  <span className="rounded bg-accent/15 px-1.5 py-0.5 text-[10px] text-accent">
                                    {t("bots.workers.running")}
                                  </span>
                                )}
                              </div>
                            </div>
                            <div className="flex shrink-0 items-center gap-1.5">
                              {d.running && d.direction === "outgoing" && (
                                <Button
                                  variant="danger"
                                  size="sm"
                                  onClick={() => {
                                    void stopDelegation(bot.id, d.delegationSessionId).then(() =>
                                      useToastStore
                                        .getState()
                                        .push({ kind: "info", title: t("bots.delegationCard.stoppedToast") }),
                                    );
                                  }}
                                >
                                  <IconPlayerStop size={11} />
                                </Button>
                              )}
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={() => {
                                  closeBotDetail();
                                  void openTab(d.delegationSessionId);
                                }}
                              >
                                {t("bots.workers.openSession")}
                              </Button>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )}

              {tab === "soul" && (
                <div className="flex h-full flex-col gap-2.5">
                  <p className="text-xs text-content-subtle">{t("bots.detail.soulHint")}</p>
                  <div className="flex items-center gap-1.5 rounded border border-emerald-500/25 bg-emerald-500/[0.06] px-2.5 py-1.5 text-[11px] text-emerald-600 dark:text-emerald-400">
                    <IconShieldCheck size={13} className="shrink-0" />
                    <span>{t("bots.detail.soulNeverGuardHint")}</span>
                  </div>
                  <textarea
                    value={soulDraft}
                    onChange={(e) => setSoulDraft(e.target.value)}
                    className="min-h-[180px] flex-1 resize-none rounded-md border border-edge bg-surface-muted/40 p-3 font-mono text-xs leading-relaxed text-content outline-none focus:border-accent"
                    spellCheck={false}
                  />
                  <div className="flex justify-end">
                    <Button
                      variant="primary"
                      size="md"
                      disabled={savingFile || soulDraft === (files?.soul ?? "")}
                      onClick={() => void handleSaveFile("soul")}
                    >
                      {t("bots.detail.save")}
                    </Button>
                  </div>
                  <div className="border-t border-edge pt-2.5">
                    <h4 className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-content-subtle">
                      {t("bots.detail.skillsTitle")}
                    </h4>
                    {skills.length === 0 ? (
                      <p className="text-xs text-content-subtle">{t("bots.detail.skillsEmpty")}</p>
                    ) : (
                      <ul className="max-h-24 space-y-1 overflow-y-auto text-[11px]">
                        {skills.map((sk) => (
                          <li key={sk.name} className="rounded border border-edge bg-surface-muted/30 px-2 py-1">
                            <span className="font-mono font-medium text-content">{sk.relativePath}</span>
                            <span className="ml-2 text-content-subtle">{sk.excerpt}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              )}

              {tab === "memory" && (
                <div className="flex h-full flex-col gap-3">
                  <p className="text-xs text-content-subtle">{t("bots.detail.memoryHint")}</p>
                  <textarea
                    value={memoryDraft}
                    onChange={(e) => setMemoryDraft(e.target.value)}
                    className="min-h-[180px] flex-1 resize-none rounded-md border border-edge bg-surface-muted/40 p-3 font-mono text-xs leading-relaxed text-content outline-none focus:border-accent"
                    spellCheck={false}
                  />
                  <div className="flex justify-end">
                    <Button
                      variant="primary"
                      size="md"
                      disabled={savingFile || memoryDraft === (files?.memory ?? "")}
                      onClick={() => void handleSaveFile("memory")}
                    >
                      {t("bots.detail.save")}
                    </Button>
                  </div>

                  {/* Inline Topic Note Editor */}
                  {activeTopic && (
                    <div className="rounded-md border border-accent/40 bg-surface-muted/30 p-2.5">
                      <div className="mb-1.5 flex items-center justify-between text-[11px]">
                        <span className="font-mono font-medium text-accent">
                          {t("bots.detail.memoryTopicEditHint", { file: activeTopic.fileName })}
                        </span>
                        <button
                          type="button"
                          onClick={() => setActiveTopic(null)}
                          className="inline-flex items-center gap-0.5 text-content-subtle hover:text-content"
                        >
                          <IconX size={12} />
                          {t("bots.detail.memoryTopicClose")}
                        </button>
                      </div>
                      <textarea
                        value={activeTopic.content}
                        onChange={(e) => setActiveTopic({ ...activeTopic, content: e.target.value })}
                        className="h-28 w-full resize-none rounded border border-edge bg-surface p-2 font-mono text-xs text-content outline-none focus:border-accent"
                        spellCheck={false}
                      />
                      <div className="mt-1.5 flex justify-end">
                        <Button
                          variant="primary"
                          size="sm"
                          disabled={savingTopic || activeTopic.content === activeTopic.original}
                          onClick={() => {
                            setSavingTopic(true);
                            void api.bot
                              .saveMemoryTopic({
                                id: bot.id,
                                fileName: activeTopic.fileName,
                                content: activeTopic.content,
                              })
                              .then((res) => {
                                setActiveTopic({ fileName: res.fileName, content: res.content, original: res.content });
                                useToastStore.getState().push({ kind: "info", title: t("bots.detail.savedToast") });
                              })
                              .catch((err) => {
                                useToastStore.getState().push({
                                  kind: "error",
                                  title: t("bots.detail.saveFailedToast", { error: (err as Error).message }),
                                });
                              })
                              .finally(() => setSavingTopic(false));
                          }}
                        >
                          {t("bots.detail.save")}
                        </Button>
                      </div>
                    </div>
                  )}

                  {/* Inline Snapshot Diff Preview */}
                  {diffSnapshot && (
                    <div className="rounded-md border border-edge bg-surface-muted/30 p-2.5">
                      <div className="mb-1.5 flex items-center justify-between text-[11px]">
                        <span className="font-medium text-content">
                          {t("bots.detail.snapshotDiffTitle")} · {formatFullTime(diffSnapshot.createdAt)}
                        </span>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              void handleRestoreSnapshot(diffSnapshot.id);
                              setDiffSnapshot(null);
                            }}
                            className="inline-flex items-center gap-1 rounded bg-accent/15 px-2 py-0.5 text-[11px] font-medium text-accent hover:bg-accent/25"
                          >
                            <IconRotateClockwise size={11} />
                            {t("bots.detail.restore")}
                          </button>
                          <button
                            type="button"
                            onClick={() => setDiffSnapshot(null)}
                            className="text-content-subtle hover:text-content"
                          >
                            <IconX size={12} />
                          </button>
                        </div>
                      </div>
                      {diffSnapshot.content === (files?.memory ?? "") ? (
                        <p className="text-[11px] text-content-subtle">{t("bots.detail.snapshotDiffNoChange")}</p>
                      ) : (
                        <pre className="max-h-32 overflow-auto rounded border border-edge bg-surface p-2 font-mono text-[10px] leading-relaxed">
                          {computeSimpleLineDiff(files?.memory ?? "", diffSnapshot.content).map((d, idx) => (
                            <div
                              key={idx}
                              className={cn(
                                d.kind === "add" && "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400",
                                d.kind === "del" && "bg-rose-500/15 text-rose-600 dark:text-rose-400",
                                d.kind === "same" && "text-content-subtle",
                              )}
                            >
                              {d.kind === "add" ? "+ " : d.kind === "del" ? "- " : "  "}
                              {d.text}
                            </div>
                          ))}
                        </pre>
                      )}
                    </div>
                  )}

                  {/* Topic files + snapshot history + forget blocklist */}
                  <div className="grid grid-cols-1 gap-3 border-t border-edge pt-3 sm:grid-cols-3">
                    <div>
                      <h4 className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-content-subtle">
                        {t("bots.detail.memoryFilesTitle")}
                      </h4>
                      {files && files.memoryFiles.length > 0 ? (
                        <ul className="max-h-28 space-y-1 overflow-y-auto text-xs text-content-muted">
                          {files.memoryFiles.map((nameItem) => (
                            <li key={nameItem}>
                              <button
                                type="button"
                                onClick={() => {
                                  void api.bot
                                    .readMemoryTopic({ id: bot.id, fileName: nameItem })
                                    .then((res) =>
                                      setActiveTopic({
                                        fileName: res.fileName,
                                        content: res.content,
                                        original: res.content,
                                      }),
                                    )
                                    .catch(() => {});
                                }}
                                className="w-full truncate rounded px-1.5 py-0.5 text-left font-mono text-[11px] text-accent hover:bg-accent/10"
                              >
                                memory/{nameItem}
                              </button>
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <p className="text-xs text-content-subtle">{t("bots.detail.memoryFilesEmpty")}</p>
                      )}
                    </div>

                    <div>
                      <h4 className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-content-subtle">
                        {t("bots.detail.memoryHistoryTitle")}
                      </h4>
                      {files && files.history.length > 0 ? (
                        <ul className="max-h-28 space-y-1.5 overflow-y-auto">
                          {files.history.map((snap) => (
                            <li
                              key={snap.id}
                              className="flex items-center justify-between gap-1.5 rounded border border-edge bg-surface-muted/30 px-2 py-1 text-[11px]"
                            >
                              <div className="min-w-0">
                                <div className="truncate text-content-muted">
                                  {t(snapshotReasonKey(snap.reason))}
                                </div>
                                <div className="truncate text-[10px] text-content-subtle">
                                  {formatFullTime(snap.createdAt)}
                                </div>
                              </div>
                              <div className="flex shrink-0 items-center gap-1">
                                <button
                                  type="button"
                                  onClick={() => {
                                    void api.bot
                                      .getMemorySnapshot({ id: bot.id, snapshotId: snap.id })
                                      .then((detail) => setDiffSnapshot(detail))
                                      .catch(() => {});
                                  }}
                                  className="rounded px-1 py-0.5 text-[10px] text-content-muted hover:bg-surface-hover hover:text-content"
                                >
                                  {t("bots.detail.snapshotDiff")}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void handleRestoreSnapshot(snap.id)}
                                  className="inline-flex items-center rounded px-1 py-0.5 text-[10px] text-accent hover:bg-accent/10"
                                  title={t("bots.detail.restore")}
                                >
                                  <IconRotateClockwise size={11} />
                                </button>
                              </div>
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <p className="text-xs text-content-subtle">{t("bots.detail.memoryHistoryEmpty")}</p>
                      )}
                    </div>

                    <div>
                      <h4 className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-content-subtle">
                        {t("bots.detail.blocklistTitle")}
                      </h4>
                      {blocklist.length > 0 ? (
                        <ul className="max-h-28 space-y-1.5 overflow-y-auto">
                          {blocklist.map((fact) => (
                            <li
                              key={fact.hash}
                              className="flex items-center justify-between gap-1.5 rounded border border-edge bg-surface-muted/30 px-2 py-1 text-[11px]"
                            >
                              <span className="min-w-0 truncate text-content-muted" title={fact.excerpt}>
                                {fact.excerpt}
                              </span>
                              <button
                                type="button"
                                onClick={() => {
                                  void api.bot
                                    .removeBlocklist({ id: bot.id, hash: fact.hash })
                                    .then((res) => {
                                      setBlocklist(res.facts);
                                      useToastStore
                                        .getState()
                                        .push({ kind: "info", title: t("bots.detail.blocklistRemovedToast") });
                                    })
                                    .catch(() => {});
                                }}
                                className="shrink-0 rounded px-1.5 py-0.5 text-[10px] text-accent hover:bg-accent/10"
                              >
                                {t("bots.detail.blocklistRemove")}
                              </button>
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <p className="text-xs text-content-subtle">{t("bots.detail.blocklistEmpty")}</p>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {tab === "inspect" && <BotInspectPanel botId={bot.id} />}

              {tab === "settings" && (
                <div className="space-y-4 pr-1">
                  {/* Avatar & Group */}
                  <div className="rounded-lg border border-edge/60 bg-surface-card-well/40 p-3">
                    <div className="flex flex-wrap items-center gap-3.5">
                      <BotAvatarView
                        avatar={{
                          icon: avatarIcon,
                          color: avatarColor,
                          imageUrl: avatarImageUrl || undefined,
                        }}
                        name={name || bot.name}
                        size={48}
                        radius={14}
                      />
                      <div className="min-w-0 flex-1 space-y-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <input
                            ref={avatarInputRef}
                            type="file"
                            accept="image/png,image/jpeg,image/webp,image/gif"
                            className="hidden"
                            onChange={(e) => void handleUploadAvatar(e)}
                          />
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            onClick={() => avatarInputRef.current?.click()}
                          >
                            <IconUpload size={12} />
                            {t("bots.avatar.change")}
                          </Button>
                          {avatarImageUrl && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={() => {
                                setAvatarImageUrl("");
                                setSelectedPresetId(null);
                              }}
                            >
                              {t("bots.avatar.removeImage")}
                            </Button>
                          )}
                        </div>
                      </div>
                    </div>
                    <div className="mt-2.5 space-y-1.5 border-t border-edge/45 pt-2.5">
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="font-medium text-content-muted">
                          {t("bots.avatar.presetsLabel")}
                        </span>
                        <span className="text-[10.5px] text-content-subtle">
                          {t("bots.avatar.presetsHint")}
                        </span>
                      </div>
                      <BotAvatarPresetGrid
                        selectedPresetId={selectedPresetId}
                        loadingPresetId={loadingPresetId}
                        onSelect={(preset) => void handleSelectPresetAvatar(preset)}
                        columns={6}
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1.2fr_1fr]">
                    <div>
                      <label className="mb-1 block text-xs font-medium text-content-muted">
                        {t("bots.create.nameLabel")}
                      </label>
                      <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={64} />
                    </div>
                    <div>
                      <label className="mb-1 block text-xs font-medium text-content-muted">
                        {t("bots.groups.label")}
                      </label>
                      <select
                        value={folderGroup}
                        onChange={(e) => setFolderGroup(e.target.value)}
                        className="h-8 w-full rounded-md border border-edge bg-surface px-2 text-xs text-content outline-none focus:border-accent"
                      >
                        <option value="">{t("bots.groups.ungrouped")}</option>
                        {allGroups.map((g) => (
                          <option key={g} value={g}>
                            {g}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  {/* Unified ChatPane-style composer box: description + model/effort/permission/provider */}
                  <div data-chat-root>
                    <label className="mb-1.5 flex items-center justify-between gap-2 text-xs font-medium text-content-muted">
                      <span>{t("bots.create.descLabel")}</span>
                      {description.trim().length > 0 && (
                        <span className="text-[10.5px] font-normal tabular-nums text-content-subtle">
                          {description.length}/8000
                        </span>
                      )}
                    </label>
                    {staleAgyAccountId && (
                      <div
                        role="status"
                        className="mb-2 flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[11.5px] leading-snug text-amber-600 dark:text-amber-300"
                      >
                        <IconAlertTriangle size={14} className="mt-0.5 shrink-0" />
                        <span>{t("bots.detail.staleAgyAccountNotice", { id: staleAgyAccountId })}</span>
                      </div>
                    )}
                    <div
                      className={cn(
                        "composer-card relative flex min-w-0 flex-col overflow-hidden rounded-[20px] border border-edge/80 bg-surface-card shadow-[0_6px_24px_-12px_rgba(0,0,0,0.28)] transition-all duration-200",
                        "focus-within:border-accent/55 focus-within:shadow-[0_8px_28px_-12px_rgba(0,0,0,0.38)]",
                      )}
                    >
                      <textarea
                        ref={descInputRef}
                        value={description}
                        onChange={(e) => setDescription(e.target.value)}
                        placeholder={t("bots.create.descPlaceholder")}
                        maxLength={8000}
                        rows={4}
                        className="min-h-[96px] w-full resize-none bg-transparent px-4 pb-2 pt-3 text-[13px] leading-relaxed text-content placeholder:text-content-subtle/75 outline-none"
                      />
                      <div className="composer-action-row flex flex-nowrap items-center justify-between gap-2 px-3 pb-2.5 pt-1">
                        <div className="composer-chips flex min-w-0 flex-1 items-center gap-1">
                          <ComposerToolbar
                            layout="pill"
                            controller={{
                              providerId,
                              model,
                              customModelId,
                              effort,
                              onEffortChange: setEffort,
                              antigravityAccountId,
                              onAccountChange: (nextAccountId) => {
                                setAntigravityAccountId(nextAccountId);
                                setStaleAgyAccountId(null);
                                const accKey =
                                  nextAccountId ?? antigravityActiveAccountId ?? "default";
                                const cached = antigravityModelsByAccount[accKey];
                                const hasModel =
                                  cached && cached.models.length > 0
                                    ? cached.models.some((m) => m.id === model)
                                    : true;
                                const nextModel = hasModel ? model : "default";
                                setModel(nextModel);
                                const levels = resolveEffortLevels({
                                  providerLevels: selectedProviderInfo?.capabilities.thinkingLevels,
                                  customModels,
                                  customModelId,
                                  model: nextModel,
                                  providerId,
                                  piModelMaps,
                                  opencodeModelVariants,
                                  antigravityModelVariants:
                                    cached?.variants ?? antigravityModelVariants,
                                });
                                setEffort((cur) => coerceEffortValue(cur, levels));
                              },
                              allowManage: true,
                              onPickModel: (nextCustomId, nextModelId) => {
                                const accKey =
                                  antigravityAccountId ?? antigravityActiveAccountId ?? "default";
                                const agyVariants =
                                  providerId === "antigravity-acp"
                                    ? (antigravityModelsByAccount[accKey]?.variants ??
                                        antigravityModelVariants)
                                    : antigravityModelVariants;
                                const levels = resolveEffortLevels({
                                  providerLevels: selectedProviderInfo?.capabilities.thinkingLevels,
                                  customModels,
                                  customModelId: nextCustomId,
                                  model: nextModelId,
                                  providerId,
                                  piModelMaps,
                                  opencodeModelVariants,
                                  antigravityModelVariants: agyVariants,
                                });
                                const switching =
                                  model !== nextModelId || customModelId !== nextCustomId;
                                setCustomModelId(nextCustomId);
                                setModel(nextModelId);
                                setEffort((cur) =>
                                  switching
                                    ? defaultEffortForLevels(levels)
                                    : coerceEffortValue(cur, levels),
                                );
                              },
                              permissionMode,
                              onPermissionChange: setPermissionMode,
                              permissionModes: effectivePermModes,
                              disabled: savingSettings,
                            }}
                          />
                        </div>
                        <div className="ml-auto flex shrink-0 items-center gap-1">
                          <ProviderDropdown
                            controller={{
                              providerId,
                              onChange: switchProvider,
                              disabled: savingSettings,
                            }}
                          />
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Project scope */}
                  <div className="space-y-2.5 rounded-md border border-edge bg-surface-muted/30 p-3">
                    <div>
                      <label className="mb-1.5 block text-xs font-medium text-content-muted">
                        {t("bots.create.projectScopeLabel")}
                      </label>
                      <div className="grid grid-cols-3 gap-1.5">
                        {(
                          [
                            ["bound", "bots.create.scopeBound"],
                            ["selected", "bots.create.scopeSelected"],
                            ["all", "bots.create.scopeAll"],
                          ] as const
                        ).map(([val, key]) => (
                          <button
                            key={val}
                            type="button"
                            onClick={() => setProjectScope(val)}
                            className={cn(
                              "rounded-md border px-2 py-1.5 text-[11px] font-medium transition-colors",
                              projectScope === val
                                ? "border-accent bg-accent/15 text-accent"
                                : "border-edge bg-surface text-content-muted hover:text-content",
                            )}
                          >
                            {t(key)}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div>
                      <label className="mb-1 block text-xs font-medium text-content-muted">
                        {t("bots.create.defaultProjectLabel")}
                      </label>
                      <select
                        value={defaultProjectId}
                        onChange={(e) => setDefaultProjectId(e.target.value)}
                        className="h-8 w-full rounded-md border border-edge bg-surface px-2 text-xs text-content outline-none focus:border-accent"
                      >
                        <option value="">{t("bots.create.noDefaultProject")}</option>
                        {activeProjects.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name} ({p.path})
                          </option>
                        ))}
                      </select>
                    </div>

                    {projectScope === "selected" && activeProjects.length > 0 && (
                      <div className="max-h-28 space-y-1 overflow-y-auto rounded border border-edge bg-surface p-2">
                        {activeProjects.map((p) => {
                          const checked = allowedProjectIds.includes(p.id) || defaultProjectId === p.id;
                          return (
                            <label
                              key={p.id}
                              className="flex cursor-pointer items-center gap-2 text-xs text-content"
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                disabled={defaultProjectId === p.id}
                                onChange={() => toggleAllowedProject(p.id)}
                              />
                              <span className="truncate">{p.name}</span>
                            </label>
                          );
                        })}
                      </div>
                    )}
                  </div>



                  {/* Stale days & scope note */}
                  <div className="space-y-2.5 rounded-md border border-edge bg-surface-muted/20 p-3">
                    <div className="flex items-center justify-between gap-3">
                      <div>
                        <div className="text-xs font-medium text-content">
                          {t("bots.detail.staleDaysLabel")}
                        </div>
                        <div className="text-[11px] text-content-subtle">
                          {t("bots.detail.staleDaysHint")}
                        </div>
                      </div>
                      <Input
                        type="number"
                        min={1}
                        max={60}
                        value={String(itemsStaleDays)}
                        onChange={(e) => setItemsStaleDays(Number(e.target.value))}
                        className="w-20 text-center"
                      />
                    </div>
                    <p className="border-t border-edge/60 pt-2 text-[11px] text-content-subtle">
                      {t("bots.detail.settingsScopeNote")}
                    </p>
                  </div>

                  {/* Paused toggle */}
                  <label className="flex cursor-pointer items-start gap-2.5 rounded-md border border-edge p-3">
                    <input
                      type="checkbox"
                      checked={paused}
                      onChange={(e) => setPaused(e.target.checked)}
                      className="mt-0.5"
                    />
                    <div>
                      <div className="text-xs font-medium text-content">{t("bots.detail.pausedLabel")}</div>
                      <div className="text-[11px] text-content-subtle">{t("bots.detail.pausedHint")}</div>
                    </div>
                  </label>

                  <div className="flex justify-end">
                    <Button
                      variant="primary"
                      size="md"
                      disabled={savingSettings || !name.trim()}
                      onClick={() => void handleSaveSettings()}
                    >
                      {t("bots.detail.save")}
                    </Button>
                  </div>

                  {/* Danger zone */}
                  <div className="rounded-md border border-danger/30 bg-danger/5 p-3">
                    <div className="mb-2 text-xs font-semibold text-danger">
                      {t("bots.detail.dangerZone")}
                    </div>
                    {files?.homeDir && (
                      <label className="mb-2.5 flex cursor-pointer items-center gap-2 text-xs text-content-muted">
                        <input
                          type="checkbox"
                          checked={deleteFolder}
                          onChange={(e) => setDeleteFolder(e.target.checked)}
                        />
                        <span className="truncate">
                          {t("bots.detail.deleteFolderOption", { path: files.homeDir })}
                        </span>
                      </label>
                    )}
                    <Button
                      variant="danger"
                      size="sm"
                      onClick={() => setConfirmDeleteOpen(true)}
                    >
                      <IconTrash size={12} />
                      {t("bots.detail.deleteBtn")}
                    </Button>
                  </div>
                </div>
              )}
            </div>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>

      <ConfirmDialog
        open={confirmDeleteOpen}
        onOpenChange={setConfirmDeleteOpen}
        title={t("bots.detail.deleteConfirm", { name: bot.name })}
        description={deleteFolder && files?.homeDir ? files.homeDir : bot.description || bot.slug}
        confirmText={t("bots.detail.deleteBtn")}
        danger
        onConfirm={() => void handleDelete()}
      />

      <WorktreeMergeBackDialog
        open={mergeTarget !== null}
        onOpenChange={(next) => {
          if (!next) {
            const prev = mergeTarget;
            setMergeTarget(null);
            if (prev && mergeMutatedRef.current) {
              mergeMutatedRef.current = false;
              void ensureWorktreeInfo(prev.repoPath);
              void loadBotSessions(bot.id);
            }
          }
        }}
        sessionId={mergeTarget?.sessionId ?? null}
        worktreePath={mergeTarget?.worktreePath ?? ""}
        repoPath={mergeTarget?.repoPath ?? null}
        onMerged={() => {
          mergeMutatedRef.current = true;
        }}
        onRemoved={() => {
          mergeMutatedRef.current = true;
        }}
        onConflictKickoff={() => {
          mergeMutatedRef.current = false;
          setMergeTarget(null);
          closeBotDetail();
        }}
      />
    </>
  );
}
