/**
 * Dual-pane modal dialog for creating a new Bot coordinator.
 *
 * Left pane: live identity preview (hero card + sidebar row preview) and a
 * simplified two-mode avatar editor (default robot avatar or local image upload
 * with auto 256x256 squircle crop — no color palette or glyph grid).
 *
 * Right pane: blank-slate creation (no template picker), name + group
 * assignment (with inline group creation), segmented project scope with pill
 * multi-select, and an enlarged ChatPane-style unified composer card combining
 * the multi-line role description textarea with `ComposerToolbar` (model,
 * thinking effort, and permission mode — defaulting to full auto-execute) and
 * `ProviderDropdown`.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BotProjectScope } from "@contracts/bot";
import type { ProviderCapabilities } from "@contracts/provider";
import { Dialog, Button, Input } from "@renderer/components/ui/index.js";
import { ComposerToolbar } from "@renderer/components/chat/ComposerToolbar.js";
import { ProviderDropdown } from "@renderer/components/chat/ProviderDropdown.js";
import { isWebTransport } from "@renderer/lib/api.js";
import { cn } from "@renderer/lib/cn.js";
import {
  IconCheck,
  IconFolder,
  IconRobot,
  IconSparkles,
  IconUpload,
} from "@renderer/lib/icons.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import {
  coerceEffortValue,
  defaultEffortForLevels,
  resolveEffortLevels,
} from "@renderer/lib/thinkingLevels.js";
import { useBotStore } from "@renderer/stores/botStore.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { useToastStore } from "@renderer/stores/toastStore.js";
import {
  BOT_COLOR_PRESETS,
  BotAvatarView,
  cropAvatarImageFile,
  renderBotGlyph,
} from "./BotAvatarView.js";
import {
  BotAvatarPresetGrid,
  presetAvatarToDataUrl,
  type BotAvatarPreset,
} from "./botAvatarPresets.js";

// Re-export for backwards compatibility with existing consumers.
export { renderBotGlyph };

type AvatarEditorTab = "presets" | "default" | "upload";

const DEFAULT_BOT_ICON = "robot";
const DEFAULT_BOT_COLOR = BOT_COLOR_PRESETS[0];
const NEW_GROUP_SENTINEL = "__mcode_new_group__";

function deriveSlugPreview(name: string): string {
  const ascii = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (ascii) return ascii.slice(0, 40);
  return "my-bot";
}

/** Resolve the provider's "full auto-execute" permission mode (`bypassPermissions`
 *  for Claude/Pi/OpenCode/Antigravity, `full-access` for Codex). */
function resolveFullAccessPermissionMode(capabilities: ProviderCapabilities | undefined): string {
  const modes = capabilities?.permissionModes ?? [];
  if (modes.some((m) => m.value === "bypassPermissions")) return "bypassPermissions";
  if (modes.some((m) => m.value === "full-access")) return "full-access";
  return "bypassPermissions";
}

export function BotCreateDialog({
  onCreated,
}: {
  /** Optional callback fired right after a new Bot is created (e.g. mobile flips to chat). */
  onCreated?: (botId: string) => void;
} = {}) {
  const open = useBotStore((s) => s.createDialogOpen);
  if (!open) return null;
  return <BotCreateDialogContent onCreated={onCreated} />;
}

function BotCreateDialogContent({ onCreated }: { onCreated?: (botId: string) => void }) {
  const { t } = useI18n();
  const initialGroup = useBotStore((s) => s.createInitialGroup);
  const bots = useBotStore((s) => s.bots);
  const customGroups = useBotStore((s) => s.customGroups);
  const addGroup = useBotStore((s) => s.addGroup);
  const closeCreateDialog = useBotStore((s) => s.closeCreateDialog);
  const createBot = useBotStore((s) => s.createBot);

  const projects = useSessionStore((s) => s.projects);
  const activeProjectId = useSessionStore((s) => s.activeProjectId);
  const providers = useSessionStore((s) => s.providers);
  const customModels = useSessionStore((s) => s.customModels);
  const piModelMaps = useSessionStore((s) => s.piModelMaps);
  const opencodeModelVariants = useSessionStore((s) => s.opencodeModelVariants);
  const antigravityModelVariants = useSessionStore((s) => s.antigravityModelVariants);
  const antigravityModelsByAccount = useSessionStore((s) => s.antigravityModelsByAccount);
  const antigravityActiveAccountId = useSessionStore((s) => s.antigravityActiveAccountId);

  const activeProjects = useMemo(() => projects.filter((p) => !p.archived), [projects]);

  const allGroups = useMemo(() => {
    const set = new Set<string>(customGroups);
    for (const b of bots) {
      if (b.folderGroup) set.add(b.folderGroup);
    }
    return Array.from(set);
  }, [customGroups, bots]);

  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [folderGroup, setFolderGroup] = useState<string>("");
  const [creatingGroupInline, setCreatingGroupInline] = useState(false);
  const [newGroupDraft, setNewGroupDraft] = useState("");
  const [avatarTab, setAvatarTab] = useState<AvatarEditorTab>("presets");
  const [imageUrl, setImageUrl] = useState<string>("");
  const [avatarColor, setAvatarColor] = useState<string>(DEFAULT_BOT_COLOR);
  const [selectedPresetId, setSelectedPresetId] = useState<string | null>(null);
  const [loadingPresetId, setLoadingPresetId] = useState<string | null>(null);
  const [projectScope, setProjectScope] = useState<BotProjectScope>("bound");
  const [defaultProjectId, setDefaultProjectId] = useState<string>("");
  const [allowedProjectIds, setAllowedProjectIds] = useState<string[]>([]);
  const [providerId, setProviderId] = useState<string>("claude-sdk");
  const [model, setModel] = useState<string>("default");
  const [customModelId, setCustomModelId] = useState<string | null>(null);
  const [antigravityAccountId, setAntigravityAccountId] = useState<string | null>(null);
  const [effort, setEffort] = useState<string>("default");
  const [permissionMode, setPermissionMode] = useState<string>("bypassPermissions");
  const [submitting, setSubmitting] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const newGroupInputRef = useRef<HTMLInputElement>(null);
  const descInputRef = useRef<HTMLTextAreaElement>(null);
  const wasInitRef = useRef(false);

  // Initialize form fields cleanly once on mount so live store updates
  // never overwrite what the user is typing.
  useEffect(() => {
    if (wasInitRef.current) return;
    wasInitRef.current = true;

    const st = useSessionStore.getState();
    const initialProviderId =
      st.providerId && st.providers.some((p) => p.id === st.providerId)
        ? st.providerId
        : (st.providers[0]?.id ?? "claude-sdk");
    const initialProv = st.providers.find((p) => p.id === initialProviderId);
    const remembered = st.lastModelByProvider[initialProviderId];
    const initModel = remembered?.model ?? (st.providerId === initialProviderId ? st.model : "default") ?? "default";
    const initCustomId =
      initialProviderId === "claude-sdk"
        ? (remembered?.customModelId ?? (st.providerId === initialProviderId ? st.customModelId : null) ?? null)
        : null;
    const initAgyAccount =
      initialProviderId === "antigravity-acp"
        ? (st.antigravityActiveAccountId ?? null)
        : null;
    const agyAccKey = initAgyAccount ?? st.antigravityActiveAccountId ?? "default";
    const agyVariants =
      initialProviderId === "antigravity-acp"
        ? (st.antigravityModelsByAccount[agyAccKey]?.variants ?? st.antigravityModelVariants)
        : st.antigravityModelVariants;
    const initLevels = resolveEffortLevels({
      providerLevels: initialProv?.capabilities.thinkingLevels,
      customModels: st.customModels,
      customModelId: initCustomId,
      model: initModel,
      providerId: initialProviderId,
      piModelMaps: st.piModelMaps,
      opencodeModelVariants: st.opencodeModelVariants,
      antigravityModelVariants: agyVariants,
    });
    const initEffort = coerceEffortValue(
      remembered?.effort ?? (st.providerId === initialProviderId ? st.effort : "default") ?? "default",
      initLevels,
    );

    const availProjects = st.projects.filter((p) => !p.archived);
    const initialProj =
      activeProjectId && availProjects.some((p) => p.id === activeProjectId)
        ? activeProjectId
        : (availProjects[0]?.id ?? "");

    setName("");
    setDescription("");
    setFolderGroup(initialGroup ?? "");
    setCreatingGroupInline(false);
    setNewGroupDraft("");
    setAvatarTab("presets");
    setImageUrl("");
    setAvatarColor(DEFAULT_BOT_COLOR);
    setSelectedPresetId(null);
    setLoadingPresetId(null);
    setDefaultProjectId(initialProj);
    setProjectScope(initialProj ? "bound" : "all");
    setAllowedProjectIds(initialProj ? [initialProj] : []);
    setProviderId(initialProviderId);
    setModel(initModel);
    setCustomModelId(initCustomId);
    setAntigravityAccountId(initAgyAccount);
    setEffort(initEffort);
    setPermissionMode(resolveFullAccessPermissionMode(initialProv?.capabilities));
    setSubmitting(false);
  }, [initialGroup, activeProjectId]);

  useEffect(() => {
    if (creatingGroupInline) {
      newGroupInputRef.current?.focus();
    }
  }, [creatingGroupInline]);

  // Auto-grow the description textarea smoothly as the user types multi-line roles.
  useEffect(() => {
    const el = descInputRef.current;
    if (!el) return;
    el.style.height = "auto";
    const nextHeight = Math.min(240, Math.max(112, el.scrollHeight));
    el.style.height = `${nextHeight}px`;
  }, [description]);

  const selectedProviderInfo = useMemo(
    () => providers.find((p) => p.id === providerId) ?? null,
    [providers, providerId],
  );
  const effectivePermModes = useMemo(
    () => (selectedProviderInfo?.capabilities.permissionModes ?? []).filter((m) => m.value !== "plan"),
    [selectedProviderInfo],
  );

  const switchProvider = useCallback((nextId: string) => {
    const st = useSessionStore.getState();
    const nextProv = st.providers.find((p) => p.id === nextId);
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
    setEffort(coerceEffortValue(remembered?.effort ?? "default", levels));
    setPermissionMode(resolveFullAccessPermissionMode(nextProv?.capabilities));
  }, []);

  const toggleAllowedProject = (projectId: string) => {
    setAllowedProjectIds((cur) =>
      cur.includes(projectId) ? cur.filter((id) => id !== projectId) : [...cur, projectId],
    );
  };

  const handleSelectPreset = async (preset: BotAvatarPreset) => {
    setLoadingPresetId(preset.id);
    try {
      const dataUrl = await presetAvatarToDataUrl(preset);
      setImageUrl(dataUrl);
      setAvatarColor(preset.color);
      setSelectedPresetId(preset.id);
      setAvatarTab("presets");
    } catch (err) {
      useToastStore.getState().push({
        kind: "error",
        title: t("bots.avatar.presetLoadFailed", { error: (err as Error).message }),
      });
    } finally {
      setLoadingPresetId((cur) => (cur === preset.id ? null : cur));
    }
  };

  const handleUploadFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      const dataUrl = await cropAvatarImageFile(file);
      setImageUrl(dataUrl);
      setSelectedPresetId(null);
      setAvatarTab("upload");
    } catch (err) {
      useToastStore.getState().push({
        kind: "error",
        title: t("bots.avatar.uploadFailed", { error: (err as Error).message }),
      });
    }
  };

  const commitInlineGroup = () => {
    const created = addGroup(newGroupDraft);
    setCreatingGroupInline(false);
    setNewGroupDraft("");
    if (created) {
      setFolderGroup(created);
    }
  };

  const submitForm = async () => {
    const trimmedName = name.trim();
    if (!trimmedName || submitting) return;
    setSubmitting(true);
    try {
      const resolvedGroup = folderGroup.trim() || null;
      if (resolvedGroup) addGroup(resolvedGroup);
      const { bot } = await createBot({
        name: trimmedName,
        description: description.trim() || undefined,
        avatar: {
          icon: DEFAULT_BOT_ICON,
          color: avatarColor,
          ...(imageUrl ? { imageUrl } : {}),
        },
        folderGroup: resolvedGroup,
        providerId,
        model,
        customModelId,
        antigravityAccountId,
        effort,
        permissionMode,
        projectScope,
        defaultProjectId: defaultProjectId || null,
        allowedProjectIds: projectScope === "selected" ? allowedProjectIds : [],
      });
      useToastStore.getState().push({
        kind: "info",
        title: t("bots.create.createdToast", { name: bot.name }),
      });
      onCreated?.(bot.id);
    } catch (err) {
      useToastStore.getState().push({
        kind: "error",
        title: t("bots.create.failedToast", { error: (err as Error).message }),
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void submitForm();
  };

  const previewScopeLabel =
    projectScope === "all"
      ? t("bots.allProjectsTag")
      : projectScope === "selected"
        ? t("bots.selectedProjectsTag", {
            n: Math.max(allowedProjectIds.length, defaultProjectId ? 1 : 0),
          })
        : (activeProjects.find((p) => p.id === defaultProjectId)?.name ?? t("bots.noProjectTag"));

  const previewAvatar = {
    icon: DEFAULT_BOT_ICON,
    color: avatarColor,
    imageUrl: imageUrl || undefined,
  };
  const previewName = name.trim() || t("bots.create.namePlaceholder");
  const slugPreview = deriveSlugPreview(name);

  return (
    <Dialog.Root open onOpenChange={(next) => { if (!next) closeCreateDialog(); }}>
      <Dialog.Portal>
        <Dialog.Backdrop />
        <Dialog.Popup className="flex h-[100dvh] max-h-[100dvh] w-full max-w-full flex-col overflow-hidden rounded-none p-0 sm:h-auto sm:max-h-[88vh] sm:w-[800px] sm:max-w-[94vw] sm:rounded-2xl">
          <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
            <div className="grid min-h-0 flex-1 grid-cols-1 overflow-y-auto md:grid-cols-[268px_minmax(0,1fr)] md:overflow-hidden">
              {/* Left pane: Live preview + three-mode avatar editor (Presets / Default / Upload) */}
              <div className="flex flex-col gap-3.5 border-b border-edge/55 bg-surface-card-well/75 p-4 md:overflow-y-auto md:border-b-0 md:border-r">
                <div className="relative flex flex-col items-center gap-2 overflow-hidden rounded-xl border border-edge/50 bg-surface px-3 py-3.5 text-center">
                  <span className="self-start text-[10px] font-semibold uppercase tracking-wider text-content-subtle">
                    {t("bots.avatar.previewLabel")}
                  </span>
                  <BotAvatarView avatar={previewAvatar} name={previewName} size={56} radius={16} />
                  <div className="max-w-full truncate text-[13.5px] font-semibold text-content">
                    {previewName}
                  </div>
                  <div className="text-[10.5px] text-content-subtle">
                    {folderGroup ? `${t("bots.groups.label")}：${folderGroup}` : t("bots.groups.ungrouped")}
                  </div>
                  <div className="mt-1 flex w-full items-center gap-2 rounded-[9px] bg-accent/10 px-2 py-1.5 text-left">
                    <BotAvatarView
                      avatar={previewAvatar}
                      name={previewName}
                      size={26}
                      radius={8}
                      status="online"
                    />
                    <div className="min-w-0 leading-tight">
                      <div className="truncate text-[11.5px] font-semibold text-content">
                        {previewName}
                      </div>
                      <div className="truncate text-[10px] text-content-subtle">
                        {previewScopeLabel}
                      </div>
                    </div>
                  </div>
                </div>

                {/* Avatar switcher: Presets / Default / Upload */}
                <div>
                  <div className="mb-1.5 flex items-center justify-between text-[11px]">
                    <span className="font-semibold text-content-muted">{t("bots.avatar.label")}</span>
                    <span className="text-[10.5px] text-content-subtle">
                      {selectedPresetId
                        ? t("bots.avatar.modePreset")
                        : imageUrl
                          ? t("bots.avatar.modeImage")
                          : t("bots.avatar.modeDefault")}
                    </span>
                  </div>
                  <div className="grid grid-cols-3 gap-0.5 rounded-[9px] border border-edge/45 bg-surface-muted p-0.5">
                    {(
                      [
                        ["presets", "bots.avatar.tabPresets"],
                        ["default", "bots.avatar.tabDefault"],
                        ["upload", "bots.avatar.tabUpload"],
                      ] as const
                    ).map(([tabId, labelKey]) => (
                      <button
                        key={tabId}
                        type="button"
                        onClick={() => {
                          setAvatarTab(tabId);
                          if (tabId === "default") {
                            setImageUrl("");
                            setSelectedPresetId(null);
                            setAvatarColor(DEFAULT_BOT_COLOR);
                          }
                        }}
                        className={cn(
                          "rounded-md py-1 text-[11px] font-medium transition-all",
                          avatarTab === tabId
                            ? "bot-contact-pill-active bg-surface-card font-semibold text-content"
                            : "text-content-subtle hover:text-content",
                        )}
                      >
                        {t(labelKey)}
                      </button>
                    ))}
                  </div>
                </div>

                {avatarTab === "presets" ? (
                  <div className="space-y-2">
                    <BotAvatarPresetGrid
                      selectedPresetId={selectedPresetId}
                      loadingPresetId={loadingPresetId}
                      onSelect={(preset) => void handleSelectPreset(preset)}
                      columns={4}
                    />
                    <p className="text-[10.5px] leading-relaxed text-content-subtle">
                      {t("bots.avatar.presetsHint")}
                    </p>
                  </div>
                ) : avatarTab === "default" ? (
                  <div className="flex flex-col items-center gap-2 rounded-[10px] border border-edge/55 bg-surface/60 px-3 py-4 text-center">
                    <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-accent/15 text-accent">
                      <IconRobot size={20} />
                    </div>
                    <p className="text-[10.5px] leading-relaxed text-content-subtle">
                      {t("bots.avatar.defaultHint")}
                    </p>
                  </div>
                ) : (
                  <div className="space-y-2">
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept="image/png,image/jpeg,image/webp,image/gif"
                      className="hidden"
                      onChange={(e) => void handleUploadFile(e)}
                    />
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      className="flex w-full flex-col items-center gap-1.5 rounded-[10px] border-[1.5px] border-dashed border-edge/85 bg-surface/60 px-3 py-4 text-center text-[11.5px] text-content-muted transition-colors hover:border-accent/70 hover:bg-accent/5 hover:text-content"
                    >
                      <IconUpload size={18} className="text-content-subtle" />
                      <span>{t("bots.avatar.uploadPrompt")}</span>
                      <span className="text-[10.5px] text-content-subtle">
                        {t("bots.avatar.uploadHint")}
                      </span>
                    </button>
                    {imageUrl && (
                      <button
                        type="button"
                        onClick={() => {
                          setImageUrl("");
                          setSelectedPresetId(null);
                          setAvatarColor(DEFAULT_BOT_COLOR);
                          setAvatarTab("default");
                        }}
                        className="w-full rounded-md py-1 text-[11px] text-content-subtle transition-colors hover:bg-surface-hover/60 hover:text-content"
                      >
                        {t("bots.avatar.removeImage")}
                      </button>
                    )}
                  </div>
                )}
              </div>

              {/* Right pane: identity, project scope, and unified composer box */}
              <div className="flex min-h-0 flex-col">
                <div className="flex items-start justify-between gap-3 px-5 pb-2.5 pt-4">
                  <div>
                    <Dialog.Title className="text-sm font-semibold text-content">
                      {t("bots.create.title")}
                    </Dialog.Title>
                    <Dialog.Description className="mt-0.5 text-[11.5px] text-content-subtle">
                      {t("bots.create.subtitle")}
                    </Dialog.Description>
                  </div>
                  <Dialog.Close />
                </div>

                <div className="flex-1 space-y-3.5 overflow-y-auto px-5 pb-4 pt-1">
                  {/* Name + Group */}
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-[1.2fr_1fr]">
                    <div>
                      <label className="mb-1 block text-[11.5px] font-semibold text-content-muted">
                        {t("bots.create.nameLabel")}
                      </label>
                      <Input
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        placeholder={t("bots.create.namePlaceholder")}
                        maxLength={64}
                        autoFocus
                        required
                      />
                    </div>
                    <div>
                      <label className="mb-1 flex items-center justify-between text-[11.5px] font-semibold text-content-muted">
                        <span>{t("bots.groups.label")}</span>
                        <span className="text-[10.5px] font-normal text-content-subtle">
                          {t("bots.groups.optional")}
                        </span>
                      </label>
                      {creatingGroupInline ? (
                        <div className="flex items-center gap-1">
                          <Input
                            ref={newGroupInputRef}
                            value={newGroupDraft}
                            onChange={(e) => setNewGroupDraft(e.target.value)}
                            placeholder={t("bots.groups.newPlaceholder")}
                            maxLength={64}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                commitInlineGroup();
                              } else if (e.key === "Escape") {
                                e.preventDefault();
                                setCreatingGroupInline(false);
                                setNewGroupDraft("");
                              }
                            }}
                            onBlur={commitInlineGroup}
                          />
                        </div>
                      ) : (
                        <select
                          value={folderGroup}
                          onChange={(e) => {
                            if (e.target.value === NEW_GROUP_SENTINEL) {
                              setCreatingGroupInline(true);
                            } else {
                              setFolderGroup(e.target.value);
                            }
                          }}
                          className="h-8 w-full rounded-lg border border-edge-input/75 bg-surface-card/65 px-2.5 text-xs text-content outline-none focus:border-accent"
                        >
                          <option value="">{t("bots.groups.ungrouped")}</option>
                          {allGroups.map((g) => (
                            <option key={g} value={g}>
                              {g}
                            </option>
                          ))}
                          <option value={NEW_GROUP_SENTINEL}>{t("bots.groups.newInline")}</option>
                        </select>
                      )}
                    </div>
                  </div>

                  {/* Project scope & binding */}
                  <div className="space-y-2.5 rounded-[11px] border border-edge/55 bg-surface-card-well/55 p-3">
                    <div className="text-[11.5px] font-semibold text-content-muted">
                      {t("bots.create.projectScopeLabel")}
                    </div>
                    <div className="grid grid-cols-3 gap-0.5 rounded-lg border border-edge/45 bg-surface-muted p-0.5">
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
                            "rounded-md px-2 py-1 text-[11px] font-medium transition-all",
                            projectScope === val
                              ? "bot-contact-pill-active bg-surface-card font-semibold text-content"
                              : "text-content-subtle hover:text-content",
                          )}
                        >
                          {t(key)}
                        </button>
                      ))}
                    </div>

                    {projectScope !== "all" && (
                      <div>
                        <label className="mb-1 block text-[11px] text-content-subtle">
                          {t("bots.create.defaultProjectLabel")}
                        </label>
                        <select
                          value={defaultProjectId}
                          onChange={(e) => setDefaultProjectId(e.target.value)}
                          className="h-8 w-full rounded-lg border border-edge-input/75 bg-surface-card/70 px-2.5 text-xs text-content outline-none focus:border-accent"
                        >
                          <option value="">{t("bots.create.noDefaultProject")}</option>
                          {activeProjects.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}

                    {projectScope === "selected" && activeProjects.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {activeProjects.map((p) => {
                          const isDefault = defaultProjectId === p.id;
                          const checked = allowedProjectIds.includes(p.id) || isDefault;
                          return (
                            <button
                              key={p.id}
                              type="button"
                              disabled={isDefault}
                              onClick={() => toggleAllowedProject(p.id)}
                              className={cn(
                                "inline-flex h-6 items-center gap-1 rounded-full border px-2.5 text-[11px] transition-colors",
                                checked
                                  ? "border-accent/65 bg-accent/15 font-medium text-accent-strong"
                                  : "border-edge/65 bg-surface text-content-muted hover:text-content",
                                isDefault && "opacity-90",
                              )}
                            >
                              {checked ? <IconCheck size={11} /> : <IconFolder size={11} />}
                              <span className="max-w-[140px] truncate">{p.name}</span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* Unified ChatPane-style composer box: enlarged description + model/effort/permission/provider */}
                  <div data-chat-root>
                    <label className="mb-1.5 flex items-center justify-between gap-2 text-[11.5px] font-semibold text-content-muted">
                      <span>{t("bots.create.descLabel")}</span>
                      {description.trim().length > 0 && (
                        <span className="text-[10.5px] font-normal tabular-nums text-content-subtle">
                          {description.length}/8000
                        </span>
                      )}
                    </label>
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
                        onKeyDown={(e) => {
                          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                            e.preventDefault();
                            void submitForm();
                          }
                        }}
                        placeholder={t("bots.create.descPlaceholder")}
                        maxLength={8000}
                        rows={4}
                        className="min-h-[112px] w-full resize-none bg-transparent px-4 pb-2 pt-3.5 text-[13.5px] leading-relaxed text-content placeholder:text-content-subtle/75 outline-none"
                      />
                      <div className="composer-action-row flex flex-wrap items-center justify-between gap-2 px-3 pb-2.5 pt-1 sm:flex-nowrap">
                        <div className="composer-chips flex min-w-0 flex-1 flex-wrap items-center gap-1">
                          <ComposerToolbar
                            layout="pill"
                            compact={isWebTransport}
                            keepModelLabel={isWebTransport}
                            controller={{
                              providerId,
                              model,
                              customModelId,
                              effort,
                              onEffortChange: setEffort,
                              antigravityAccountId,
                              onAccountChange: (nextAccountId) => {
                                setAntigravityAccountId(nextAccountId);
                                const accKey = nextAccountId ?? antigravityActiveAccountId ?? "default";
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
                                  antigravityModelVariants: cached?.variants ?? antigravityModelVariants,
                                });
                                setEffort((cur) => coerceEffortValue(cur, levels));
                              },
                              allowManage: !isWebTransport,
                              onPickModel: (nextCustomId, nextModelId) => {
                                const accKey = antigravityAccountId ?? antigravityActiveAccountId ?? "default";
                                const agyVariants =
                                  providerId === "antigravity-acp"
                                    ? (antigravityModelsByAccount[accKey]?.variants ?? antigravityModelVariants)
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
                                const switching = model !== nextModelId || customModelId !== nextCustomId;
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
                              disabled: submitting,
                            }}
                          />
                        </div>
                        <div className="ml-auto flex shrink-0 items-center gap-1">
                          <ProviderDropdown
                            controller={{
                              providerId,
                              onChange: switchProvider,
                              disabled: submitting,
                            }}
                          />
                        </div>
                      </div>
                    </div>
                    <p className="mt-1.5 flex items-center gap-1.5 px-1 text-[10.5px] leading-relaxed text-content-subtle">
                      <IconSparkles size={11} className="shrink-0 text-accent" />
                      <span>{t("bots.create.descSoulHint")}</span>
                    </p>
                  </div>
                </div>
              </div>
            </div>

            {/* Footer */}
            <div className="pb-safe-2 flex items-center justify-between gap-3 border-t border-edge/50 bg-surface-card-well/45 px-4 pt-2.5 sm:px-5 sm:py-2.5">
              <span className="truncate font-mono text-[10.5px] text-content-subtle">
                {t("bots.avatar.slugHint", { slug: slugPreview })}
              </span>
              <div className="flex shrink-0 items-center gap-2">
                <Button type="button" variant="ghost" size="md" onClick={closeCreateDialog}>
                  {t("common.cancel")}
                </Button>
                <Button
                  type="submit"
                  variant="primary"
                  size="md"
                  disabled={!name.trim() || submitting}
                >
                  {submitting ? t("bots.create.creating") : t("bots.create.submit")}
                </Button>
              </div>
            </div>
          </form>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
