/**
 * Dual-pane modal dialog for creating a new Bot coordinator.
 *
 * Left pane: live identity preview (hero card + sidebar row preview) and a
 * three-tab avatar editor (local image upload with auto 256x256 squircle crop,
 * 10-glyph icon grid, and 8-color accent palette).
 *
 * Right pane: 2x3 starter templates, name + group assignment (with inline
 * group creation), description, segmented project scope with pill multi-select,
 * default engine/permission, and live home-directory slug hint.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { BotProjectScope } from "@contracts/bot";
import { Dialog, Button, Input } from "@renderer/components/ui/index.js";
import { cn } from "@renderer/lib/cn.js";
import {
  IconCheck,
  IconFolder,
  IconRobot,
  IconUpload,
} from "@renderer/lib/icons.js";
import { useI18n, type MessageId } from "@renderer/lib/i18n/index.js";
import { useBotStore } from "@renderer/stores/botStore.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { useToastStore } from "@renderer/stores/toastStore.js";
import {
  BOT_COLOR_PRESETS,
  BOT_ICON_CHOICES,
  BotAvatarView,
  cropAvatarImageFile,
  renderBotGlyph,
} from "./BotAvatarView.js";

// Re-export for backwards compatibility with existing consumers.
export { renderBotGlyph };

type AvatarEditorTab = "upload" | "icon" | "color";

const NEW_GROUP_SENTINEL = "__mcode_new_group__";

function deriveSlugPreview(name: string, templateId: string): string {
  const ascii = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (ascii) return ascii.slice(0, 40);
  if (templateId) return `${templateId}-bot`;
  return "my-bot";
}

export function BotCreateDialog() {
  const { t } = useI18n();
  const open = useBotStore((s) => s.createDialogOpen);
  const initialGroup = useBotStore((s) => s.createInitialGroup);
  const bots = useBotStore((s) => s.bots);
  const customGroups = useBotStore((s) => s.customGroups);
  const addGroup = useBotStore((s) => s.addGroup);
  const closeCreateDialog = useBotStore((s) => s.closeCreateDialog);
  const templates = useBotStore((s) => s.templates);
  const createBot = useBotStore((s) => s.createBot);

  const projects = useSessionStore((s) => s.projects);
  const activeProjectId = useSessionStore((s) => s.activeProjectId);
  const providers = useSessionStore((s) => s.providers);

  const activeProjects = useMemo(() => projects.filter((p) => !p.archived), [projects]);

  const allGroups = useMemo(() => {
    const set = new Set<string>(customGroups);
    for (const b of bots) {
      if (b.folderGroup) set.add(b.folderGroup);
    }
    return Array.from(set);
  }, [customGroups, bots]);

  const [selectedTemplateId, setSelectedTemplateId] = useState<string>("");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [folderGroup, setFolderGroup] = useState<string>("");
  const [creatingGroupInline, setCreatingGroupInline] = useState(false);
  const [newGroupDraft, setNewGroupDraft] = useState("");
  const [avatarTab, setAvatarTab] = useState<AvatarEditorTab>("upload");
  const [color, setColor] = useState<string>(BOT_COLOR_PRESETS[0]);
  const [icon, setIcon] = useState<string>("robot");
  const [imageUrl, setImageUrl] = useState<string>("");
  const [projectScope, setProjectScope] = useState<BotProjectScope>("bound");
  const [defaultProjectId, setDefaultProjectId] = useState<string>("");
  const [allowedProjectIds, setAllowedProjectIds] = useState<string[]>([]);
  const [providerId, setProviderId] = useState<string>("claude-sdk");
  const [model, setModel] = useState<string>("default");
  const [effort, setEffort] = useState<string>("default");
  const [permissionMode, setPermissionMode] = useState<string>("default");
  const [submitting, setSubmitting] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const newGroupInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setSelectedTemplateId("");
    setName("");
    setDescription("");
    setFolderGroup(initialGroup ?? "");
    setCreatingGroupInline(false);
    setNewGroupDraft("");
    setAvatarTab("upload");
    setColor(BOT_COLOR_PRESETS[0]);
    setIcon("robot");
    setImageUrl("");
    const initialProj =
      activeProjectId && activeProjects.some((p) => p.id === activeProjectId)
        ? activeProjectId
        : (activeProjects[0]?.id ?? "");
    setDefaultProjectId(initialProj);
    setProjectScope(initialProj ? "bound" : "all");
    setAllowedProjectIds(initialProj ? [initialProj] : []);
    setProviderId(providers[0]?.id ?? "claude-sdk");
    setModel("default");
    setEffort("default");
    setPermissionMode("default");
    setSubmitting(false);
  }, [open, initialGroup, activeProjectId, activeProjects, providers]);

  useEffect(() => {
    if (creatingGroupInline) {
      newGroupInputRef.current?.focus();
    }
  }, [creatingGroupInline]);

  const applyTemplate = (templateId: string) => {
    setSelectedTemplateId(templateId);
    if (!templateId) {
      setIcon("robot");
      setColor(BOT_COLOR_PRESETS[0]);
      return;
    }
    const tpl = templates.find((item) => item.id === templateId);
    if (!tpl) return;
    setName((cur) => cur.trim() || tpl.defaultName);
    setIcon(tpl.avatar.icon);
    setColor(tpl.avatar.color);
  };

  const toggleAllowedProject = (projectId: string) => {
    setAllowedProjectIds((cur) =>
      cur.includes(projectId) ? cur.filter((id) => id !== projectId) : [...cur, projectId],
    );
  };

  const handleUploadFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      const dataUrl = await cropAvatarImageFile(file);
      setImageUrl(dataUrl);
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

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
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
          icon,
          color,
          ...(imageUrl ? { imageUrl } : {}),
        },
        folderGroup: resolvedGroup,
        providerId,
        model,
        effort,
        permissionMode,
        projectScope,
        defaultProjectId: defaultProjectId || null,
        allowedProjectIds: projectScope === "selected" ? allowedProjectIds : [],
        templateId: selectedTemplateId || undefined,
      });
      useToastStore.getState().push({
        kind: "info",
        title: t("bots.create.createdToast", { name: bot.name }),
      });
    } catch (err) {
      useToastStore.getState().push({
        kind: "error",
        title: t("bots.create.failedToast", { error: (err as Error).message }),
      });
    } finally {
      setSubmitting(false);
    }
  };

  const selectedProviderInfo = useMemo(
    () => providers.find((p) => p.id === providerId) ?? null,
    [providers, providerId],
  );
  const builtinModels = selectedProviderInfo?.capabilities.builtinModels ?? [];
  const thinkingLevels = selectedProviderInfo?.capabilities.thinkingLevels ?? [];

  const previewScopeLabel =
    projectScope === "all"
      ? t("bots.allProjectsTag")
      : projectScope === "selected"
        ? t("bots.selectedProjectsTag", {
            n: Math.max(
              allowedProjectIds.length,
              defaultProjectId ? 1 : 0,
            ),
          })
        : (activeProjects.find((p) => p.id === defaultProjectId)?.name ?? t("bots.noProjectTag"));

  const previewAvatar = { icon, color, imageUrl: imageUrl || undefined };
  const previewName = name.trim() || t("bots.create.namePlaceholder");
  const slugPreview = deriveSlugPreview(name, selectedTemplateId);

  return (
    <Dialog.Root open={open} onOpenChange={(next) => { if (!next) closeCreateDialog(); }}>
      <Dialog.Portal>
        <Dialog.Backdrop />
        <Dialog.Popup className="flex max-h-[88vh] w-[780px] max-w-[94vw] flex-col overflow-hidden rounded-2xl p-0">
          <form onSubmit={(e) => void handleSubmit(e)} className="flex min-h-0 flex-1 flex-col">
            <div className="grid min-h-0 flex-1 grid-cols-1 overflow-y-auto md:grid-cols-[256px_minmax(0,1fr)] md:overflow-hidden">
              {/* Left pane: Live preview + three-mode avatar editor */}
              <div className="flex flex-col gap-3.5 border-b border-edge/55 bg-surface-card-well/75 p-4 md:overflow-y-auto md:border-b-0 md:border-r">
                <div
                  className="relative flex flex-col items-center gap-2 overflow-hidden rounded-xl border border-edge/50 bg-surface px-3 py-3.5 text-center"
                  style={{
                    backgroundImage: `radial-gradient(200px 100px at 50% 0%, color-mix(in srgb, ${color} 16%, transparent), transparent 75%)`,
                  }}
                >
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

                {/* Avatar mode switcher */}
                <div>
                  <div className="mb-1.5 flex items-center justify-between text-[11px]">
                    <span className="font-semibold text-content-muted">{t("bots.avatar.label")}</span>
                    <span className="text-[10.5px] text-content-subtle">
                      {imageUrl ? t("bots.avatar.modeImage") : t("bots.avatar.modeIcon")}
                    </span>
                  </div>
                  <div className="grid grid-cols-3 gap-0.5 rounded-[9px] border border-edge/45 bg-surface-muted p-0.5">
                    {(
                      [
                        ["upload", "bots.avatar.tabUpload"],
                        ["icon", "bots.avatar.tabIcon"],
                        ["color", "bots.avatar.tabColor"],
                      ] as const
                    ).map(([tabId, labelKey]) => (
                      <button
                        key={tabId}
                        type="button"
                        onClick={() => setAvatarTab(tabId)}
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

                {avatarTab === "upload" && (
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
                        onClick={() => setImageUrl("")}
                        className="w-full rounded-md py-1 text-[11px] text-content-subtle transition-colors hover:bg-surface-hover/60 hover:text-content"
                      >
                        {t("bots.avatar.removeImage")}
                      </button>
                    )}
                  </div>
                )}

                {avatarTab === "icon" && (
                  <div className="grid grid-cols-5 gap-1.5">
                    {BOT_ICON_CHOICES.map((ic) => (
                      <button
                        key={ic}
                        type="button"
                        onClick={() => {
                          setImageUrl("");
                          setIcon(ic);
                        }}
                        className={cn(
                          "flex h-9 items-center justify-center rounded-[9px] border transition-colors",
                          !imageUrl && icon === ic
                            ? "border-accent bg-accent/15 text-accent-strong"
                            : "border-edge/55 bg-surface text-content-muted hover:border-edge hover:bg-surface-hover/40 hover:text-content",
                        )}
                      >
                        {renderBotGlyph(ic, 16)}
                      </button>
                    ))}
                  </div>
                )}

                {avatarTab === "color" && (
                  <div className="space-y-2">
                    <div className="grid grid-cols-4 gap-2 py-0.5">
                      {BOT_COLOR_PRESETS.map((c) => (
                        <button
                          key={c}
                          type="button"
                          onClick={() => setColor(c)}
                          className={cn(
                            "flex h-7 items-center justify-center rounded-lg text-white transition-transform hover:scale-105",
                            color === c && "ring-2 ring-accent ring-offset-2 ring-offset-surface",
                          )}
                          style={{ backgroundColor: c }}
                        >
                          {color === c && <IconCheck size={13} />}
                        </button>
                      ))}
                    </div>
                    <p className="text-[10.5px] leading-relaxed text-content-subtle">
                      {t("bots.avatar.colorHint")}
                    </p>
                  </div>
                )}
              </div>

              {/* Right pane: structured form sections */}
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
                  {/* Template selector (2x3 / 3-col compact cards) */}
                  <div>
                    <label className="mb-1.5 block text-[11.5px] font-semibold text-content-muted">
                      {t("bots.create.templateLabel")}
                    </label>
                    <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
                      <button
                        type="button"
                        onClick={() => applyTemplate("")}
                        className={cn(
                          "flex flex-col items-start gap-0.5 rounded-[10px] border p-2 text-left transition-colors",
                          selectedTemplateId === ""
                            ? "border-accent/80 bg-accent/10"
                            : "border-edge/55 bg-surface-card/55 hover:border-edge hover:bg-surface-hover/40",
                        )}
                      >
                        <span className="flex items-center gap-1.5 text-[11.5px] font-semibold text-content">
                          <span className="inline-flex h-[18px] w-[18px] items-center justify-center rounded-[5px] bg-accent/15 text-accent">
                            <IconRobot size={11} />
                          </span>
                          <span className="truncate">{t("bots.template.scratch")}</span>
                        </span>
                        <span className="line-clamp-1 text-[10.5px] text-content-subtle">
                          {t("bots.template.scratchDesc")}
                        </span>
                      </button>
                      {templates.map((tpl) => (
                        <button
                          key={tpl.id}
                          type="button"
                          onClick={() => applyTemplate(tpl.id)}
                          className={cn(
                            "flex flex-col items-start gap-0.5 rounded-[10px] border p-2 text-left transition-colors",
                            selectedTemplateId === tpl.id
                              ? "border-accent/80 bg-accent/10"
                              : "border-edge/55 bg-surface-card/55 hover:border-edge hover:bg-surface-hover/40",
                          )}
                        >
                          <span className="flex items-center gap-1.5 text-[11.5px] font-semibold text-content">
                            <span
                              className="inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-[5px] text-white"
                              style={{ backgroundColor: tpl.avatar.color }}
                            >
                              {renderBotGlyph(tpl.avatar.icon, 11)}
                            </span>
                            <span className="truncate">{t(tpl.nameKey as MessageId)}</span>
                          </span>
                          <span className="line-clamp-1 text-[10.5px] text-content-subtle">
                            {t(tpl.descriptionKey as MessageId)}
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>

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

                  {/* Description */}
                  <div>
                    <label className="mb-1 block text-[11.5px] font-semibold text-content-muted">
                      {t("bots.create.descLabel")}
                    </label>
                    <Input
                      value={description}
                      onChange={(e) => setDescription(e.target.value)}
                      placeholder={t("bots.create.descPlaceholder")}
                      maxLength={400}
                    />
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

                  {/* Provider + Permission mode */}
                  <div className="grid grid-cols-2 gap-2.5">
                    <div>
                      <label className="mb-1 block text-[11.5px] font-semibold text-content-muted">
                        {t("bots.create.providerLabel")}
                      </label>
                      <select
                        value={providerId}
                        onChange={(e) => {
                          setProviderId(e.target.value);
                          setModel("default");
                          setEffort("default");
                        }}
                        className="h-8 w-full rounded-lg border border-edge-input/75 bg-surface-card/65 px-2.5 text-xs text-content outline-none focus:border-accent"
                      >
                        {providers.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.displayName}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="mb-1 block text-[11.5px] font-semibold text-content-muted">
                        {t("bots.create.permissionLabel")}
                      </label>
                      <select
                        value={permissionMode}
                        onChange={(e) => setPermissionMode(e.target.value)}
                        className="h-8 w-full rounded-lg border border-edge-input/75 bg-surface-card/65 px-2.5 text-xs text-content outline-none focus:border-accent"
                      >
                        <option value="default">{t("bots.create.permDefault")}</option>
                        <option value="acceptEdits">{t("bots.create.permAcceptEdits")}</option>
                        <option value="bypassPermissions">{t("bots.create.permBypass")}</option>
                      </select>
                    </div>
                  </div>
                  {(builtinModels.length > 0 || thinkingLevels.length > 0) && (
                    <div className="grid grid-cols-2 gap-2.5">
                      <div>
                        <label className="mb-1 block text-[11.5px] font-semibold text-content-muted">
                          {t("bots.create.modelLabel")}
                        </label>
                        <select
                          value={model}
                          onChange={(e) => setModel(e.target.value)}
                          className="h-8 w-full rounded-lg border border-edge-input/75 bg-surface-card/65 px-2.5 text-xs text-content outline-none focus:border-accent"
                        >
                          <option value="default">{t("bots.create.modelDefault")}</option>
                          {builtinModels.map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.label}
                            </option>
                          ))}
                        </select>
                      </div>
                      {thinkingLevels.length > 0 && (
                        <div>
                          <label className="mb-1 block text-[11.5px] font-semibold text-content-muted">
                            {t("bots.create.effortLabel")}
                          </label>
                          <select
                            value={effort}
                            onChange={(e) => setEffort(e.target.value)}
                            className="h-8 w-full rounded-lg border border-edge-input/75 bg-surface-card/65 px-2.5 text-xs text-content outline-none focus:border-accent"
                          >
                            <option value="default">{t("bots.create.effortDefault")}</option>
                            {thinkingLevels
                              .filter((lv) => lv.value !== "default")
                              .map((lv) => (
                                <option key={lv.value} value={lv.value}>
                                  {lv.label}
                                </option>
                              ))}
                          </select>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>

            {/* Footer */}
            <div className="flex items-center justify-between gap-3 border-t border-edge/50 bg-surface-card-well/45 px-5 py-2.5">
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
