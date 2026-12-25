/**
 * AutomationWorkbenchForm — create/edit workbench hosted directly inside
 * SchedPanel's right stage (no duplicate back-button header).
 *
 * The prompt input box is a 1:1 copy of ChatPane's normal chat composer
 * (reusing the exact same `composer-card`, `ContentTagChip` + `TagPopover`,
 * `pendingImages` + `MediaLightbox`, `RenderErrorBoundary` + `ComposerEditor`,
 * `useComposerRowFit` + `ComposerToolbar` + `ProviderDropdown`,
 * `AntigravityUsageBar`, `FileMentionPicker` mention/attach,
 * `SlashCommandPicker`, and `SessionReferencePicker`), with ONLY the send
 * button hidden inside the composer card; save actions live in the workbench
 * footer below.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Menu } from "@base-ui/react/menu";
import type {
  Automation,
  AutomationPluginRef,
  AutomationSchedule,
} from "@contracts/automation";
import { computeUpcomingRuns } from "@contracts/automation";
import type { Project, Session } from "@contracts/session";
import type {
  AutomationSaveInput,
  AutomationWebhookConfig,
  FileSearchEntry,
  PluginMentionCandidate,
  PluginMentionDescriptor,
  SkillInfo,
} from "@contracts/ipc";
import { DEFAULT_AUTOMATION_WEBHOOK_CONFIG } from "@contracts/ipc";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { useToastStore } from "@renderer/stores/toastStore.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { api } from "@renderer/lib/api.js";
import { cn } from "@renderer/lib/cn.js";
import { isElectron } from "@renderer/lib/platform.js";
import { projectDisplayColor, projectInitial } from "@renderer/lib/projectAvatar.js";
import {
  FILE_DRAG_MIME,
  appendUniqueFileTags,
  appendUniqueSessionTags,
  composePromptWithTags,
  isImageFilePath,
  makeContentTag,
  makeFileTag,
  makePluginMentionTag,
  shouldPromoteToTag,
  type ContentTag,
} from "@renderer/lib/contentTag.js";
import { useComposerRowFit } from "@renderer/hooks/useComposerRowFit.js";
import { useSuppressBrowserView } from "@renderer/hooks/useSuppressBrowserView.js";
import {
  IconAlertTriangle,
  IconArrowsMaximize,
  IconCheck,
  IconChevronDown,
  IconClock,
  IconPencil,
  IconPlayerPlay,
  IconPlus,
  IconPuzzle,
  IconX,
} from "@renderer/lib/icons.js";
import {
  ComposerEditor,
  type ComposerEditorHandle,
} from "@renderer/components/chat/ComposerEditor.js";
import { ComposerToolbar } from "@renderer/components/chat/ComposerToolbar.js";
import { ContentTagChip } from "@renderer/components/chat/ContentTagChip.js";
import { TagPopover } from "@renderer/components/chat/TagPopover.js";
import { ProviderDropdown } from "@renderer/components/chat/ProviderDropdown.js";
import { SlashCommandPicker } from "@renderer/components/chat/SlashCommandPicker.js";
import { FileMentionPicker } from "@renderer/components/chat/FileMentionPicker.js";
import { SessionReferencePicker } from "@renderer/components/chat/SessionReferencePicker.js";
import { RenderErrorBoundary } from "@renderer/components/chat/RenderErrorBoundary.js";
import { AntigravityUsageBar } from "@renderer/components/chat/AntigravityUsageBar.js";
import { MediaLightbox, type MediaItem } from "@renderer/components/chat/mediaGallery.js";
import {
  coerceEffortValue,
  defaultEffortForLevels,
  resolveEffortLevels,
} from "@renderer/lib/thinkingLevels.js";
import { ScheduleEditor } from "./ScheduleEditor.js";
import { AutomationWebhookSection } from "./AutomationWebhookSection.js";
import { describeSchedule, fmtClock } from "./automationFormat.js";

const PASTE_FILE_MAX_BYTES = 50 * 1024 * 1024;
const MAX_PENDING_IMAGES = 10;
const TRIGGER_CHARS: Record<string, "mention" | "slash"> = {
  "@": "mention",
  "/": "slash",
};

interface PendingImage {
  id: string;
  name: string;
  dataUrl: string;
  /** Resolved local file path (OS drop or saved clipboard file) passed in filePaths on save. */
  filePath?: string;
}

interface RememberedProviderPick {
  model: string;
  customModelId: string | null;
  effort: string;
  permissionMode: string;
}

export interface AutomationWorkbenchDraftSeed {
  title?: string;
  prompt?: string;
  projectId?: string | null;
  parentSessionId?: string | null;
  providerId?: string;
  model?: string;
  customModelId?: string | null;
  antigravityAccountId?: string | null;
  effort?: string;
  permissionMode?: string;
  schedule?: AutomationSchedule;
  pluginRefs?: AutomationPluginRef[];
  filePaths?: string[];
  skillNames?: string[];
  webhookConfig?: AutomationWebhookConfig | null;
}

interface FormState {
  title: string;
  projectId: string | null;
  parentSessionId: string | null;
  prompt: string;
  pluginRefs: AutomationPluginRef[];
  filePaths: string[];
  skillNames: string[];
  providerId: string;
  model: string;
  customModelId: string | null;
  antigravityAccountId: string | null;
  effort: string;
  permissionMode: string;
  schedule: AutomationSchedule;
  enabled: boolean;
  keepRuns: number;
  webhookConfig: AutomationWebhookConfig;
}

function formatPluginRefLabel(ref: AutomationPluginRef): string {
  return ref.mode === "plugin" ? `@${ref.prefix}` : `@${ref.prefix}:${ref.label}`;
}

function pluginRefKey(ref: AutomationPluginRef): string {
  return ref.mode === "plugin"
    ? `p:${ref.pluginKey}`
    : `i:${ref.pluginKey}:${ref.mentionId}:${ref.itemId}`;
}

function buildInitialTags(form: Pick<FormState, "filePaths" | "pluginRefs">): ContentTag[] {
  const fileTags = form.filePaths.map((p) => makeFileTag(p));
  const pluginTags = form.pluginRefs
    .filter((r): r is Extract<AutomationPluginRef, { mode: "item" }> => r.mode === "item")
    .map((r) =>
      makePluginMentionTag({
        pluginKey: r.pluginKey,
        mentionId: r.mentionId,
        itemId: r.itemId,
        label: r.label,
        prefix: r.prefix,
      }),
    );
  return [...fileTags, ...pluginTags];
}

function baseName(path: string): string {
  const segs = path.split(/[/\\]/);
  return segs[segs.length - 1] || path;
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function AutomationWorkbenchForm({
  task,
  seedDraft,
  onCancel,
  onSaved,
}: {
  /** Existing task for edit mode; null = create mode. */
  task: Automation | null;
  /** Optional initial values when creating from chat proposal or panel. */
  seedDraft?: AutomationWorkbenchDraftSeed | null;
  onCancel: () => void;
  onSaved: (saved: Automation, runImmediately: boolean) => void;
}) {
  const { t, locale } = useI18n();
  const providers = useSessionStore((s) => s.providers);
  const projects = useSessionStore((s) => s.projects);
  const projectColors = useSessionStore((s) => s.projectColors);
  const storeSkills = useSessionStore((s) => s.skills);
  const pluginApps = useSessionStore((s) => s.pluginApps);
  const customModels = useSessionStore((s) => s.customModels);
  const piModelMaps = useSessionStore((s) => s.piModelMaps);
  const opencodeModelVariants = useSessionStore((s) => s.opencodeModelVariants);
  const antigravityModelVariants = useSessionStore((s) => s.antigravityModelVariants);
  const antigravityModelsByAccount = useSessionStore((s) => s.antigravityModelsByAccount);
  const antigravityActiveAccountId = useSessionStore((s) => s.antigravityActiveAccountId);
  const inlineFileMention = useSessionStore((s) => s.inlineFileMention);
  const pasteTagThresholdChars = useSessionStore((s) => s.pasteTagThresholdChars);
  const pastePlainText = useSessionStore((s) => s.pastePlainText);
  const saveAutomation = useSessionStore((s) => s.saveAutomation);
  const runAutomationNow = useSessionStore((s) => s.runAutomationNow);

  const activeProjects = useMemo(
    () => projects.filter((p) => !p.archived),
    [projects],
  );

  const initialForm = useMemo<FormState>(() => {
    const st = useSessionStore.getState();
    const activeSess = st.activeSessionId ? st.getSessionById(st.activeSessionId) : undefined;
    const defaultProjId =
      seedDraft?.projectId ??
      task?.projectId ??
      activeSess?.projectId ??
      st.activeProjectId ??
      st.projects.find((p) => !p.archived)?.id ??
      st.projects[0]?.id ??
      null;
    const providerId = task?.providerId ?? seedDraft?.providerId ?? st.providerId ?? "claude-sdk";
    const prov = st.providers.find((p) => p.id === providerId);
    const provLevels = prov?.capabilities.thinkingLevels;
    const rawPerm = task?.permissionMode ?? seedDraft?.permissionMode ?? st.permissionMode ?? "acceptEdits";
    const allowedPerms = (prov?.capabilities.permissionModes ?? []).filter((m) => m.value !== "plan");
    const permissionMode =
      rawPerm === "plan"
        ? (allowedPerms.some((m) => m.value === "acceptEdits")
            ? "acceptEdits"
            : (allowedPerms[0]?.value ?? "acceptEdits"))
        : rawPerm;
    return {
      title: task?.title ?? seedDraft?.title ?? "",
      projectId: defaultProjId,
      parentSessionId:
        task?.parentSessionId ??
        seedDraft?.parentSessionId ??
        (activeSess?.kind === "chat" ? activeSess.id : null),
      prompt: task?.prompt ?? seedDraft?.prompt ?? "",
      pluginRefs: [...(task?.pluginRefs ?? seedDraft?.pluginRefs ?? [])],
      filePaths: [...(task?.filePaths ?? seedDraft?.filePaths ?? [])],
      skillNames: [...(task?.skillNames ?? seedDraft?.skillNames ?? [])],
      providerId,
      model: task?.model ?? seedDraft?.model ?? st.model ?? "default",
      customModelId:
        task !== null
          ? task.customModelId
          : seedDraft?.customModelId !== undefined
            ? seedDraft.customModelId
            : st.customModelId,
      antigravityAccountId:
        task !== null
          ? (task.antigravityAccountId ?? null)
          : seedDraft?.antigravityAccountId !== undefined
            ? seedDraft.antigravityAccountId
            : (activeSess?.antigravityAccountId ?? st.antigravityActiveAccountId ?? null),
      effort: coerceEffortValue(task?.effort ?? seedDraft?.effort ?? st.effort ?? "default", provLevels),
      permissionMode,
      schedule: task?.schedule ?? seedDraft?.schedule ?? { type: "daily", time: "09:00" },
      enabled: task ? task.enabled : true,
      keepRuns: task?.keepRuns ?? 20,
      webhookConfig: (task?.webhookConfig ?? seedDraft?.webhookConfig)
        ? {
            enabled: Boolean((task?.webhookConfig ?? seedDraft?.webhookConfig)!.enabled),
            onStatus: (task?.webhookConfig ?? seedDraft?.webhookConfig)!.onStatus ?? "all",
            channelIds: [...((task?.webhookConfig ?? seedDraft?.webhookConfig)!.channelIds ?? [])],
          }
        : { ...DEFAULT_AUTOMATION_WEBHOOK_CONFIG },
    };
  }, [task, seedDraft]);

  const [form, setForm] = useState<FormState>(initialForm);
  const [schedOpen, setSchedOpen] = useState(!task);
  const [saving, setSaving] = useState(false);
  const [showError, setShowError] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [modelNudgePulse, setModelNudgePulse] = useState(0);

  // Content tags & staged images (1:1 mirror of ChatPane's composer state)
  const [tags, setTags] = useState<ContentTag[]>(() => buildInitialTags(initialForm));
  const [openTagId, setOpenTagId] = useState<string | null>(null);
  const [tagAnchorRect, setTagAnchorRect] = useState<DOMRect | null>(null);
  const chipRefs = useRef<Map<string, HTMLSpanElement>>(new Map());

  const [pendingImages, setPendingImages] = useState<PendingImage[]>([]);
  const [pendingImagePreviewIdx, setPendingImagePreviewIdx] = useState<number | null>(null);
  const pendingImageMediaItems = useMemo<MediaItem[]>(
    () =>
      pendingImages.map((img) => ({
        kind: "image" as const,
        src: img.dataUrl,
        name: img.name,
      })),
    [pendingImages],
  );

  // Local per-provider selection cache so switching providers behaves like ChatPane
  const localProviderMemoryRef = useRef<Record<string, RememberedProviderPick>>({});

  // Project-scoped skills for `/` picker
  const project = projects.find((p) => p.id === form.projectId) ?? null;
  const [projectSkills, setProjectSkills] = useState<SkillInfo[]>(storeSkills);
  useEffect(() => {
    let cancelled = false;
    api.skills
      .list(project?.path ? { projectPath: project.path } : {})
      .then(({ skills }) => {
        if (!cancelled) setProjectSkills(skills);
      })
      .catch(() => {
        if (!cancelled) setProjectSkills(storeSkills);
      });
    return () => {
      cancelled = true;
    };
  }, [project?.path, storeSkills]);

  // Responsive action-row fitting (exact same hook as ChatPane)
  const {
    rowRef: composerActionRowRef,
    cardRef: composerCardRef,
    tier: composerTier,
    hideEffort: composerHideEffort,
  } = useComposerRowFit(false);

  // Trigger & picker state (exact same pickers as ChatPane)
  const editorRef = useRef<ComposerEditorHandle>(null);
  const triggerStartRef = useRef<number | null>(null);
  const [pickerKind, setPickerKind] = useState<"mention" | "slash" | null>(null);
  const [pickerQuery, setPickerQuery] = useState("");
  const [pickerAnchor, setPickerAnchor] = useState<DOMRect | null>(null);
  const [attachPickerOpen, setAttachPickerOpen] = useState(false);
  const [attachAnchor, setAttachAnchor] = useState<DOMRect | null>(null);
  const [sessionRefPickerOpen, setSessionRefPickerOpen] = useState(false);
  const [sessionRefAnchor, setSessionRefAnchor] = useState<DOMRect | null>(null);

  // Pill-tracking refs for bidirectional Backspace sync (file + skill pills, matching ChatPane)
  const filePillPathsRef = useRef<Set<string>>(new Set());
  const skillPillNamesRef = useRef<Set<string>>(new Set());
  const hydratingRef = useRef(false);
  const inlineFileMentionRef = useRef(inlineFileMention);
  inlineFileMentionRef.current = inlineFileMention;

  // Re-initialize form & hydrate inline pills when editing target changes
  useEffect(() => {
    setForm(initialForm);
    setTags(buildInitialTags(initialForm));
    setPendingImages([]);
    setPendingImagePreviewIdx(null);
    setOpenTagId(null);
    setTagAnchorRect(null);
    setSchedOpen(!task);
    setShowError(false);
    setPickerKind(null);
    setAttachPickerOpen(false);
    setSessionRefPickerOpen(false);
    triggerStartRef.current = null;

    const hydrate = (): boolean => {
      const ed = editorRef.current;
      if (!ed) return false;
      hydratingRef.current = true;
      filePillPathsRef.current = new Set();
      skillPillNamesRef.current = new Set();
      try {
        ed.setText(initialForm.prompt);
        if (initialForm.skillNames.length > 0) {
          ed.convertSkillMarkersToPills(initialForm.skillNames);
        }
        if (inlineFileMentionRef.current && initialForm.filePaths.length > 0) {
          ed.convertFileMarkersToPills(
            initialForm.filePaths.map((p) => ({ path: p, label: baseName(p) })),
          );
        }
        filePillPathsRef.current = new Set(ed.getFilePillPaths());
        skillPillNamesRef.current = new Set(ed.getSkillPillNames());
      } finally {
        hydratingRef.current = false;
      }
      return true;
    };
    if (!hydrate()) {
      const timer = window.setTimeout(() => hydrate(), 45);
      return () => window.clearTimeout(timer);
    }
  }, [initialForm, task]);

  // Keep file tags ↔ form.filePaths and inline file pills in lockstep
  useEffect(() => {
    const filePathsFromTags = tags
      .filter((tg) => tg.kind === "file" && tg.filePath)
      .map((tg) => tg.filePath!);
    setForm((f) => {
      if (
        f.filePaths.length === filePathsFromTags.length &&
        f.filePaths.every((p, i) => p === filePathsFromTags[i])
      ) {
        return f;
      }
      return { ...f, filePaths: filePathsFromTags };
    });

    const editor = editorRef.current;
    if (!editor) return;
    const pillPaths = new Set(editor.getFilePillPaths());
    filePillPathsRef.current = pillPaths;
    if (!inlineFileMention) return;

    const orphanPills = [...pillPaths].filter(
      (p) => !tags.some((tg) => tg.kind === "file" && tg.filePath === p),
    );
    if (orphanPills.length > 0) {
      setTags((prev) => appendUniqueFileTags(prev, orphanPills));
    }
    const missing = tags
      .filter((tg) => tg.kind === "file" && tg.filePath && !pillPaths.has(tg.filePath))
      .map((tg) => ({ path: tg.filePath!, label: baseName(tg.filePath!) }));
    if (missing.length > 0) {
      editor.convertFileMarkersToPills(missing);
      filePillPathsRef.current = new Set(editor.getFilePillPaths());
    }
  }, [tags, inlineFileMention]);

  const visibleTags = useMemo(
    () => (inlineFileMention ? tags.filter((tg) => tg.kind !== "file") : tags),
    [tags, inlineFileMention],
  );

  const enabledPluginKeys = useMemo(
    () => new Set(pluginApps.filter((p) => p.enabled && p.approved).map((p) => p.key)),
    [pluginApps],
  );

  const nextRunTs = useMemo(
    () => computeUpcomingRuns(form.schedule, 1, new Date())[0] ?? null,
    [form.schedule],
  );

  const draftProvider = providers.find((p) => p.id === form.providerId);
  const draftPermModes = useMemo(
    () => (draftProvider?.capabilities.permissionModes ?? []).filter((m) => m.value !== "plan"),
    [draftProvider],
  );

  /** Switch provider with remembered model/effort/permission restoration
   *  (mirroring sessionStore.setProvider in ChatPane). */
  const switchProvider = useCallback(
    (nextId: string): void => {
      const st = useSessionStore.getState();
      const nextProv = st.providers.find((p) => p.id === nextId);
      const nextPerms = (nextProv?.capabilities.permissionModes ?? []).filter(
        (m) => m.value !== "plan",
      );

      const nextAgyAccount =
        nextId === "antigravity-acp"
          ? (form.antigravityAccountId ?? st.antigravityActiveAccountId ?? null)
          : form.antigravityAccountId;

      setForm((f) => {
        if (f.providerId !== nextId) {
          localProviderMemoryRef.current[f.providerId] = {
            model: f.model,
            customModelId: f.customModelId,
            effort: f.effort,
            permissionMode: f.permissionMode,
          };
        }
        const localMem = localProviderMemoryRef.current[nextId];
        const storeMem = st.lastModelByProvider[nextId];
        const rememberedModel = localMem?.model ?? storeMem?.model ?? "default";
        const rememberedCustomId =
          nextId === "claude-sdk"
            ? (localMem?.customModelId ?? storeMem?.customModelId ?? null)
            : null;
        const agyAccKey = nextAgyAccount ?? st.antigravityActiveAccountId ?? "default";
        const agyVariants =
          nextId === "antigravity-acp"
            ? (st.antigravityModelsByAccount[agyAccKey]?.variants ?? st.antigravityModelVariants)
            : st.antigravityModelVariants;
        const levels = resolveEffortLevels({
          providerLevels: nextProv?.capabilities.thinkingLevels,
          customModels: st.customModels,
          customModelId: rememberedCustomId,
          model: rememberedModel,
          providerId: nextId,
          piModelMaps: st.piModelMaps,
          opencodeModelVariants: st.opencodeModelVariants,
          antigravityModelVariants: agyVariants,
        });
        const candidateEffort = localMem?.effort ?? storeMem?.effort ?? f.effort;
        const candidatePerm = localMem?.permissionMode ?? storeMem?.permissionMode ?? f.permissionMode;
        const nextPerm =
          candidatePerm !== "plan" && nextPerms.some((m) => m.value === candidatePerm)
            ? candidatePerm
            : nextPerms.some((m) => m.value === "acceptEdits")
              ? "acceptEdits"
              : (nextPerms[0]?.value ?? "acceptEdits");
        return {
          ...f,
          providerId: nextId,
          model: rememberedModel,
          customModelId: rememberedCustomId,
          antigravityAccountId: nextAgyAccount,
          effort: coerceEffortValue(candidateEffort, levels),
          permissionMode: nextPerm,
        };
      });

      // Trigger on-demand model discovery for EVERY lazy-loaded provider
      // (OpenCode / Pi / Codex / Antigravity), matching sessionStore.setProvider.
      if (nextId === "antigravity-acp") {
        void st.reloadAntigravityAccounts();
      }
      void st.ensureProviderModelsLoaded(nextId, nextAgyAccount ?? undefined);
    },
    [form.antigravityAccountId],
  );

  /** Exact ChatPane trigger-detection algorithm: skips atomic pills cleanly
   *  and never re-opens a closed picker on net-deletion keystrokes. */
  const recomputePicker = useCallback(
    (v: string, caret: number, allowOpen = true) => {
      const pillRanges = editorRef.current?.getPillRanges() ?? [];
      const inPill = (pos: number) => pillRanges.some(([s, e]) => pos >= s && pos < e);

      let i = caret;
      while (i > 0) {
        if (inPill(i - 1)) {
          const range = pillRanges.find(([s, e]) => i - 1 >= s && i - 1 < e);
          if (range) {
            i = range[0];
            continue;
          }
        }
        const ch = v[i - 1];
        const triggerKind = TRIGGER_CHARS[ch];
        if (triggerKind) {
          const atLineStart = i - 1 === 0 || /[\s([{,，。；;、]/.test(v[i - 2]);
          if (!atLineStart) {
            if (pickerKind !== null) setPickerKind(null);
            return;
          }
          const token = v.slice(i, caret);
          if (/\s/.test(token)) {
            if (pickerKind !== null) setPickerKind(null);
            return;
          }
          if (pickerKind !== triggerKind) {
            if (!allowOpen) return;
            triggerStartRef.current = i - 1;
            const rect = editorRef.current?.getRect();
            if (rect) setPickerAnchor(rect);
            setPickerKind(triggerKind);
          }
          setPickerQuery(token);
          return;
        }
        if (/\s/.test(ch)) break;
        i -= 1;
      }
      if (pickerKind !== null) setPickerKind(null);
    },
    [pickerKind],
  );

  /** Mirror Backspace pill deletions in the editor back into tags / pluginRefs / skillNames. */
  const syncDeletedPills = useCallback(() => {
    const ed = editorRef.current;
    if (!ed) return;

    const filePaths = new Set(ed.getFilePillPaths());
    const removedFiles = [...filePillPathsRef.current].filter((p) => !filePaths.has(p));
    filePillPathsRef.current = filePaths;
    if (removedFiles.length > 0) {
      setTags((prev) => {
        const next = prev.filter(
          (tg) => !(tg.kind === "file" && tg.filePath && removedFiles.includes(tg.filePath)),
        );
        return next.length === prev.length ? prev : next;
      });
    }

    const skillNames = new Set(ed.getSkillPillNames());
    const removedSkills = [...skillPillNamesRef.current].filter((name) => !skillNames.has(name));
    skillPillNamesRef.current = skillNames;
    if (removedSkills.length > 0) {
      setForm((f) => ({
        ...f,
        skillNames: f.skillNames.filter((s) => !removedSkills.includes(s)),
      }));
    }
  }, []);

  const handleEditorChange = useCallback(
    (text: string, textDelta: number) => {
      if (hydratingRef.current) return;
      syncDeletedPills();
      setForm((f) => ({ ...f, prompt: text }));
      const caret = editorRef.current?.getCaretOffset() ?? -1;
      if (caret >= 0) recomputePicker(text, caret, textDelta >= 0);
    },
    [syncDeletedPills, recomputePicker],
  );

  const clearTriggerToken = useCallback(() => {
    const editor = editorRef.current;
    const start = triggerStartRef.current;
    if (editor && start !== null) {
      const caret = editor.getCaretOffset();
      if (caret >= start) editor.deleteTextRange(start, caret);
      setForm((f) => ({ ...f, prompt: editor.getTextWithSkills() }));
      requestAnimationFrame(() => editorRef.current?.setCaretOffset(start));
    }
    triggerStartRef.current = null;
    setPickerKind(null);
    setPickerQuery("");
  }, []);

  /** Exact ChatPane helper: insert `/` or `@` at caret so recomputePicker opens
   *  the inline picker and the user can immediately type to filter. */
  const insertTriggerChar = useCallback(
    (ch: string) => {
      if (saving) return;
      const editor = editorRef.current;
      if (!editor) return;
      const text = editor.getTextWithSkills();
      const caret = editor.getCaretOffset();
      const pos = caret >= 0 ? caret : text.length;
      const needsNewline = pos > 0 && !/\s/.test(text[pos - 1] ?? "");
      editor.setCaretOffset(pos);
      editor.insertText(needsNewline ? `\n${ch}` : ch);
    },
    [saving],
  );

  const openAttachPicker = useCallback(() => {
    if (saving) return;
    const rect = editorRef.current?.getRect();
    if (rect) setAttachAnchor(rect);
    setAttachPickerOpen(true);
  }, [saving]);

  const openSessionRefPicker = useCallback(() => {
    if (saving) return;
    const rect = editorRef.current?.getRect();
    if (rect) setSessionRefAnchor(rect);
    setSessionRefPickerOpen(true);
  }, [saving]);

  // Image staging (exact ChatPane flow + local file persistence for scheduled runs)
  const stageImage = useCallback(
    (name: string, dataUrl: string, existingPath?: string, base64Bytes?: string) => {
      const id = `img_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      setPendingImages((prev) => {
        if (prev.length >= MAX_PENDING_IMAGES) {
          useToastStore.getState().push({
            kind: "warning",
            title: t("chat.toast.tooManyImages"),
            body: t("chat.toast.tooManyImagesBody", { n: MAX_PENDING_IMAGES }),
          });
          return prev;
        }
        return [...prev, { id, name, dataUrl, filePath: existingPath }];
      });
      if (!existingPath && base64Bytes) {
        void api.clipboardFile
          .save({ name, bytes: base64Bytes })
          .then((res) => {
            if (res.ok && res.path) {
              setPendingImages((prev) =>
                prev.map((img) => (img.id === id ? { ...img, filePath: res.path } : img)),
              );
            }
          })
          .catch((err) => console.warn("save staged image failed:", err));
      }
    },
    [t],
  );

  const stageImageFile = useCallback(
    (file: File, existingPath?: string) => {
      if (file.size > PASTE_FILE_MAX_BYTES) {
        useToastStore.getState().push({
          kind: "warning",
          title: t("chat.toast.imageTooLarge"),
          body: t("chat.toast.tooLargeBody", { name: file.name }),
        });
        return;
      }
      const name =
        file.name ||
        (file.type ? `pasted-${file.type.split("/").pop() || "image"}` : "pasted-image");
      const mime = file.type.startsWith("image/") ? file.type : "image/png";
      void file
        .arrayBuffer()
        .then((buf) => toBase64(new Uint8Array(buf)))
        .then((data) => stageImage(name, `data:${mime};base64,${data}`, existingPath, data))
        .catch((err) => {
          console.warn("stage pasted image failed:", err);
        });
    },
    [stageImage, t],
  );

  const handlePickImages = useCallback(async () => {
    if (saving) return;
    try {
      const res = await api.file.pickImages({});
      for (const img of res.images) {
        stageImage(img.name, `data:${img.mimeType};base64,${img.data}`, undefined, img.data);
      }
      if (res.skipped.length > 0) {
        useToastStore.getState().push({
          kind: "warning",
          title: t("chat.toast.imagesSkipped"),
          body: t("chat.toast.imagesSkippedBody", {
            names: res.skipped.join(locale === "en" ? ", " : "、"),
          }),
        });
      }
    } catch (err) {
      console.warn("pickImages failed:", err);
    }
  }, [saving, stageImage, t, locale]);

  const removePendingImage = useCallback((id: string) => {
    setPendingImages((prev) => prev.filter((img) => img.id !== id));
    setPendingImagePreviewIdx(null);
  }, []);

  /** Switch `@query` to `@<prefix>:` to drill into the plugin's concrete items
   *  (identical to ChatPane.handleSelectPluginPrefix). */
  const handleSelectPluginPrefix = useCallback((desc: PluginMentionDescriptor) => {
    const editor = editorRef.current;
    const start = triggerStartRef.current;
    const caret = editor?.getCaretOffset() ?? -1;
    const nextToken = `@${desc.effectivePrefix}:`;
    if (editor && start !== null && caret >= 0) {
      editor.replaceTextRange(start, caret, nextToken);
      setForm((f) => ({ ...f, prompt: editor.getTextWithSkills() }));
      setPickerQuery(`${desc.effectivePrefix}:`);
      setPickerKind("mention");
    }
  }, []);

  /** Confirm a concrete plugin mention candidate: clear `@<prefix>:<query>`
   *  and attach a `pluginMention` ContentTagChip inside the composer card
   *  (1:1 identical to ChatPane.handlePickPluginMention). */
  const handlePickPluginMention = useCallback(
    (desc: PluginMentionDescriptor, cand: PluginMentionCandidate) => {
      const ref: AutomationPluginRef = {
        mode: "item",
        pluginKey: desc.pluginKey,
        pluginId: desc.pluginId,
        mentionId: desc.mentionId,
        itemId: cand.id,
        prefix: desc.effectivePrefix,
        label: cand.label,
      };
      const key = pluginRefKey(ref);
      setForm((f) =>
        f.pluginRefs.some((r) => pluginRefKey(r) === key)
          ? f
          : { ...f, pluginRefs: [...f.pluginRefs, ref] },
      );
      setTags((prev) => {
        if (
          prev.some(
            (tg) =>
              tg.kind === "pluginMention" &&
              tg.pluginMentionMeta?.pluginKey === ref.pluginKey &&
              tg.pluginMentionMeta?.mentionId === ref.mentionId &&
              tg.pluginMentionMeta?.itemId === ref.itemId,
          )
        ) {
          return prev;
        }
        return [
          ...prev,
          makePluginMentionTag({
            pluginKey: desc.pluginKey,
            mentionId: desc.mentionId,
            itemId: cand.id,
            label: cand.label,
            prefix: desc.effectivePrefix,
          }),
        ];
      });
      clearTriggerToken();
    },
    [clearTriggerToken],
  );

  const handleMentionPickFiles = useCallback(
    (files: FileSearchEntry[]) => {
      if (files.length === 0) {
        setPickerKind(null);
        return;
      }
      setTags((prev) => appendUniqueFileTags(prev, files.map((f) => f.path)));
      if (inlineFileMention) {
        const editor = editorRef.current;
        const pills = files.map((f) => ({ path: f.path, label: f.name || baseName(f.path) }));
        const start = triggerStartRef.current;
        const caret = editor?.getCaretOffset() ?? -1;
        if (editor && start !== null && caret >= 0) {
          editor.insertFilePills(pills, start, Math.max(start, caret));
        } else {
          editor?.appendFilePills(pills);
        }
        if (editor) {
          filePillPathsRef.current = new Set(editor.getFilePillPaths());
          setForm((f) => ({ ...f, prompt: editor.getTextWithSkills() }));
        }
        triggerStartRef.current = null;
        setPickerKind(null);
        setPickerQuery("");
      } else {
        clearTriggerToken();
      }
    },
    [inlineFileMention, clearTriggerToken],
  );

  const handleAttachPickFiles = useCallback(
    (files: FileSearchEntry[]) => {
      if (files.length > 0) {
        setTags((prev) => appendUniqueFileTags(prev, files.map((f) => f.path)));
        if (inlineFileMention) {
          editorRef.current?.appendFilePills(
            files.map((f) => ({ path: f.path, label: f.name || baseName(f.path) })),
          );
          if (editorRef.current) {
            filePillPathsRef.current = new Set(editorRef.current.getFilePillPaths());
            setForm((f) => ({ ...f, prompt: editorRef.current?.getTextWithSkills() ?? f.prompt }));
          }
        }
      }
      setAttachPickerOpen(false);
      requestAnimationFrame(() => editorRef.current?.focus());
    },
    [inlineFileMention],
  );

  const handleSessionRefPick = useCallback((picked: Session[]) => {
    setTags((prev) =>
      appendUniqueSessionTags(
        prev,
        picked.map((s) => ({
          sessionId: s.id,
          title: s.title,
          providerId: s.providerId,
          projectId: s.projectId,
        })),
        null,
      ),
    );
    setSessionRefPickerOpen(false);
    requestAnimationFrame(() => editorRef.current?.focus());
  }, []);

  const handlePickSkill = useCallback((skill: SkillInfo) => {
    setForm((f) =>
      f.skillNames.includes(skill.name)
        ? f
        : { ...f, skillNames: [...f.skillNames, skill.name] },
    );
    const editor = editorRef.current;
    const start = triggerStartRef.current;
    if (editor && start !== null) {
      const caret = editor.getCaretOffset();
      editor.insertSkill(skill, start, Math.max(start, caret));
      skillPillNamesRef.current = new Set(editor.getSkillPillNames());
      setForm((f) => ({ ...f, prompt: editor.getTextWithSkills() }));
    }
    triggerStartRef.current = null;
    setPickerKind(null);
    setPickerQuery("");
  }, []);

  // Paste promotion & expand-to-editor (exact ChatPane flow)
  const handlePromotePaste = useCallback((text: string) => {
    setTags((prev) => [...prev, makeContentTag(text)]);
  }, []);

  const handleExpandTag = useCallback(
    (tagId: string) => {
      const tag = tags.find((tg) => tg.id === tagId);
      if (tag) editorRef.current?.insertText(tag.content);
      setTags((prev) => prev.filter((tg) => tg.id !== tagId));
      setOpenTagId(null);
      setTagAnchorRect(null);
      requestAnimationFrame(() => editorRef.current?.focus());
    },
    [tags],
  );

  // Clipboard & external OS file/image paste/drop (exact ChatPane flow)
  const handlePasteFiles = useCallback(
    (files: File[]) => {
      for (const file of files) {
        if (file.type.startsWith("image/")) {
          stageImageFile(file);
          continue;
        }
        if (file.size > PASTE_FILE_MAX_BYTES) {
          useToastStore.getState().push({
            kind: "warning",
            title: t("chat.toast.fileTooLarge"),
            body: t("chat.toast.tooLargeBody", { name: file.name }),
          });
          continue;
        }
        const name =
          file.name ||
          (file.type ? `pasted-${file.type.split("/").pop() || "file"}` : "pasted-file");
        void file
          .arrayBuffer()
          .then((buf) => toBase64(new Uint8Array(buf)))
          .then((bytes) => api.clipboardFile.save({ name, bytes }))
          .then((res) => {
            const path = res.ok && res.path ? res.path : null;
            if (path) {
              setTags((prev) => [...prev, makeFileTag(path, name)]);
            }
          })
          .catch((err) => {
            console.warn("paste external file failed:", err);
          });
      }
    },
    [stageImageFile, t],
  );

  const handleExternalDrop = useCallback(
    (files: File[]) => {
      const byPath: string[] = [];
      const pathless: File[] = [];
      for (const file of files) {
        const path = api.file.getPathForFile(file);
        if (!path) {
          pathless.push(file);
        } else if (isImageFilePath(path)) {
          stageImageFile(file, path);
        } else {
          byPath.push(path);
        }
      }
      if (byPath.length > 0) setTags((prev) => appendUniqueFileTags(prev, byPath));
      if (pathless.length > 0) handlePasteFiles(pathless);
    },
    [handlePasteFiles, stageImageFile],
  );

  const removePluginRef = useCallback((ref: AutomationPluginRef) => {
    const key = pluginRefKey(ref);
    setForm((f) => ({
      ...f,
      pluginRefs: f.pluginRefs.filter((r) => pluginRefKey(r) !== key),
    }));
    if (ref.mode === "item") {
      setTags((prev) =>
        prev.filter(
          (tg) =>
            !(
              tg.kind === "pluginMention" &&
              tg.pluginMentionMeta?.pluginKey === ref.pluginKey &&
              tg.pluginMentionMeta?.mentionId === ref.mentionId &&
              tg.pluginMentionMeta?.itemId === ref.itemId
            ),
        ),
      );
    }
  }, []);

  const removeFilePath = useCallback((path: string) => {
    setTags((prev) => prev.filter((tg) => !(tg.kind === "file" && tg.filePath === path)));
    editorRef.current?.removePillById("fileMention", path);
    if (editorRef.current) {
      filePillPathsRef.current = new Set(editorRef.current.getFilePillPaths());
      setForm((f) => ({ ...f, prompt: editorRef.current?.getTextWithSkills() ?? f.prompt }));
    }
  }, []);

  const pasteTags = useMemo(() => tags.filter((tg) => tg.kind === "paste"), [tags]);
  const sessionTags = useMemo(() => tags.filter((tg) => tg.kind === "session"), [tags]);
  const hasComposerContent =
    form.prompt.trim().length > 0 ||
    tags.length > 0 ||
    pendingImages.length > 0;
  const projectOk = form.projectId !== null;

  const handleSave = async (runImmediately: boolean): Promise<void> => {
    if (!hasComposerContent || !projectOk || saving) {
      setShowError(true);
      return;
    }
    // Mirror ChatPane's model-pick guard: providers that require an explicit
    // model pick refuse saving with "default" and nudge the model chip in place.
    const needsExplicitModel =
      form.providerId === "claude-sdk" ||
      form.providerId === "pi-sdk" ||
      form.providerId === "codex-sdk" ||
      form.providerId === "opencode-sdk" ||
      form.providerId === "antigravity-acp";
    if (needsExplicitModel && (!form.model || form.model === "default")) {
      setModelNudgePulse((n) => n + 1);
      return;
    }
    setSaving(true);
    try {
      const serialized = editorRef.current?.serialize();
      const rawPrompt = (serialized?.text ?? form.prompt).trim();
      let finalPrompt = composePromptWithTags(rawPrompt, pasteTags).trim();

      // Resolve any referenced historical sessions so their context survives in the scheduled task
      if (sessionTags.length > 0) {
        const blocks: string[] = [];
        for (const st of sessionTags) {
          const sid = st.sessionMeta?.sessionId;
          if (!sid) continue;
          try {
            const preview = await api.session.contextPreview({
              sessionId: sid,
              untilMessageId: st.sessionMeta?.untilMessageId,
            });
            if (preview?.previewText?.trim()) {
              blocks.push(
                `--- referenced session: ${preview.title || st.sessionMeta?.title || sid} ---\n${preview.previewText.trim()}\n--- end ---`,
              );
            }
          } catch {
            /* ignore unavailable session preview */
          }
        }
        if (blocks.length > 0) {
          finalPrompt = finalPrompt ? `${finalPrompt}\n\n${blocks.join("\n\n")}` : blocks.join("\n\n");
        }
      }

      const imagePaths = pendingImages
        .map((img) => img.filePath)
        .filter((p): p is string => Boolean(p));
      const mergedFilePaths = Array.from(new Set([...form.filePaths, ...imagePaths]));
      const mergedSkills = Array.from(
        new Set([...form.skillNames, ...(serialized?.skillNames ?? [])]),
      );

      if (!finalPrompt && mergedFilePaths.length > 0) {
        finalPrompt = mergedFilePaths.map((p) => `@${baseName(p)}`).join(" ");
      }
      if (!finalPrompt && form.pluginRefs.length > 0) {
        finalPrompt = form.pluginRefs.map(formatPluginRefLabel).join(" ");
      }

      const title =
        form.title.trim() ||
        finalPrompt.slice(0, 40) + (finalPrompt.length > 40 ? "…" : "") ||
        t("automation.formUntitled");
      const input: AutomationSaveInput = {
        ...(task ? { id: task.id } : {}),
        projectId: form.projectId!,
        ...(!task && form.parentSessionId ? { parentSessionId: form.parentSessionId } : {}),
        title,
        prompt: finalPrompt,
        skillNames: mergedSkills,
        filePaths: mergedFilePaths,
        pluginRefs: form.pluginRefs,
        providerId: form.providerId,
        model: form.model,
        customModelId: form.customModelId,
        antigravityAccountId: form.antigravityAccountId,
        effort: form.effort,
        permissionMode: form.permissionMode,
        schedule: form.schedule,
        enabled: form.enabled,
        keepRuns: form.keepRuns,
        webhookConfig: form.webhookConfig.enabled ? form.webhookConfig : null,
      };
      const saved = await saveAutomation(input);
      if (!saved) return;
      if (runImmediately) {
        void runAutomationNow(saved.id);
      }
      onSaved(saved, runImmediately);
    } finally {
      setSaving(false);
    }
  };

  const legacyWholePlugins = useMemo(
    () => form.pluginRefs.filter((r) => r.mode === "plugin"),
    [form.pluginRefs],
  );
  const offlinePlugins = useMemo(
    () => form.pluginRefs.filter((r) => !enabledPluginKeys.has(r.pluginKey)),
    [form.pluginRefs, enabledPluginKeys],
  );

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-surface-card-well/35">
      {/* Clean stage header — NO stacked "← 返回任务中心" button */}
      <div className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-edge/70 bg-surface px-5">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-accent/25 bg-accent/10 text-accent">
            {task ? <IconPencil size={14} /> : <IconPlus size={15} />}
          </div>
          <h2 className="truncate text-sm font-semibold text-content">
            {task
              ? `${t("automation.editorEditTitle")} · ${task.title}`
              : t("automation.newTaskFull")}
          </h2>
        </div>
        <span className="hidden text-[11px] text-content-subtle lg:inline">
          {t("automation.unifiedHint")}
        </span>
      </div>

      {/* Centered Workbench Body */}
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-6">
        <div data-chat-root className="mx-auto flex w-full max-w-[820px] flex-col gap-3">
          {/* Task title & basic switches */}
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={form.title}
              onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))}
              placeholder={t("automation.editorTitlePlaceholder")}
              className="h-9 min-w-[220px] flex-1 rounded-xl border border-edge bg-surface px-3.5 text-xs font-semibold text-content outline-none transition-all placeholder:font-normal placeholder:text-content-subtle focus:border-accent focus:shadow-[0_0_0_3px_rgb(var(--accent)/0.12)]"
            />
            <label className="flex h-9 items-center gap-1.5 rounded-xl border border-edge bg-surface px-2.5 text-xs text-content-muted">
              <span>{t("automation.keepLabel")}</span>
              <input
                type="number"
                min={1}
                max={200}
                value={form.keepRuns}
                onChange={(e) => {
                  const n = Number.parseInt(e.target.value, 10);
                  setForm((f) => ({
                    ...f,
                    keepRuns: Number.isFinite(n) ? Math.min(200, Math.max(1, n)) : f.keepRuns,
                  }));
                }}
                className="w-11 bg-transparent text-center font-semibold text-content outline-none"
              />
              <span>{t("automation.keepUnit")}</span>
            </label>
            <button
              type="button"
              onClick={() => setForm((f) => ({ ...f, enabled: !f.enabled }))}
              className={cn(
                "flex h-9 items-center gap-2 rounded-xl border px-3 text-xs font-medium transition-colors",
                form.enabled
                  ? "border-accent/35 bg-accent/10 text-accent"
                  : "border-edge bg-surface text-content-muted",
              )}
            >
              <span
                className={cn(
                  "h-2 w-2 rounded-full",
                  form.enabled ? "bg-accent" : "bg-content-subtle/40",
                )}
              />
              <span>
                {form.enabled ? t("automation.enabledLabel") : t("automation.pausedLabel")}
              </span>
            </button>
          </div>

          {!projectOk && (
            <div className="rounded-xl border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning">
              {t("automation.needProject")}
            </div>
          )}

          {/* Collapsible ScheduleEditor panel */}
          {schedOpen && (
            <div className="rounded-2xl border border-edge/70 bg-surface p-3.5 shadow-apple-card">
              <ScheduleEditor
                schedule={form.schedule}
                onChange={(schedule) => setForm((f) => ({ ...f, schedule }))}
              />
            </div>
          )}

          {/* ★ 1:1 COPY OF CHAT COMPOSER (send button hidden) ★ */}
          <div className="flex flex-col">
            {/* Composer-top chips row — mirrors ChatPane's SessionDirectoryChip + WorktreeModeChip */}
            <div className="flex flex-wrap items-center gap-1 px-1 pb-1">
              <ProjectPickerChip
                projects={activeProjects.length > 0 ? activeProjects : projects}
                projectColors={projectColors}
                selectedId={form.projectId}
                onSelect={(projectId) => setForm((f) => ({ ...f, projectId }))}
              />
              <button
                type="button"
                onClick={() => setSchedOpen((o) => !o)}
                className={cn(
                  "inline-flex select-none items-center gap-1.5 rounded-md px-2 py-1 text-xs outline-none transition-colors duration-100",
                  schedOpen
                    ? "bg-accent/12 font-medium text-accent"
                    : "text-content-muted hover:bg-surface-hover hover:text-content",
                )}
                title={describeSchedule(form.schedule)}
              >
                <IconClock size={13} className="shrink-0 opacity-80" />
                <span className="font-medium">{describeSchedule(form.schedule)}</span>
                {nextRunTs !== null && (
                  <span className="text-[11px] opacity-75">· {fmtClock(nextRunTs)}</span>
                )}
                <IconChevronDown
                  size={12}
                  className={cn(
                    "shrink-0 opacity-60 transition-transform duration-150",
                    schedOpen && "rotate-180",
                  )}
                />
              </button>
            </div>

            <div className="relative">
              <div
                ref={composerCardRef}
                className={cn(
                  "composer-card relative flex min-w-0 flex-col overflow-hidden rounded-[22px] border border-edge/80 bg-surface-card shadow-[0_6px_24px_-10px_rgba(0,0,0,0.32)] transition-all duration-200",
                  "focus-within:border-accent/55 focus-within:shadow-[0_8px_28px_-10px_rgba(0,0,0,0.42)]",
                  dragOver && "border-accent ring-4 ring-accent/20",
                  showError && !hasComposerContent && "border-danger",
                )}
                onDragOver={(e) => {
                  const types = e.dataTransfer.types;
                  if (types.includes(FILE_DRAG_MIME) || types.includes("Files")) {
                    e.preventDefault();
                    e.dataTransfer.dropEffect = "copy";
                    if (!dragOver) setDragOver(true);
                  }
                }}
                onDragLeave={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                    setDragOver(false);
                  }
                }}
                onDrop={(e) => {
                  const path = e.dataTransfer.getData(FILE_DRAG_MIME);
                  if (path) {
                    e.preventDefault();
                    setDragOver(false);
                    setTags((prev) => appendUniqueFileTags(prev, [path]));
                    return;
                  }
                  const files = Array.from(e.dataTransfer.files);
                  if (files.length === 0) return;
                  e.preventDefault();
                  setDragOver(false);
                  handleExternalDrop(files);
                }}
              >
                {visibleTags.length > 0 && (
                  <div className="flex flex-wrap gap-1 px-2 pt-2">
                    {visibleTags.map((tag) => (
                      <ContentTagChip
                        key={tag.id}
                        ref={(el) => {
                          if (el) chipRefs.current.set(tag.id, el);
                          else chipRefs.current.delete(tag.id);
                        }}
                        tag={tag}
                        open={openTagId === tag.id}
                        onToggle={() => {
                          setOpenTagId((cur) => {
                            if (cur === tag.id) return null;
                            const el = chipRefs.current.get(tag.id);
                            if (el) setTagAnchorRect(el.getBoundingClientRect());
                            return tag.id;
                          });
                        }}
                        onRemove={() => {
                          if (tag.kind === "file" && tag.filePath) {
                            removeFilePath(tag.filePath);
                          } else if (tag.kind === "pluginMention" && tag.pluginMentionMeta) {
                            const pm = tag.pluginMentionMeta;
                            setTags((prev) => prev.filter((tg) => tg.id !== tag.id));
                            setForm((f) => ({
                              ...f,
                              pluginRefs: f.pluginRefs.filter(
                                (r) =>
                                  !(
                                    r.mode === "item" &&
                                    r.pluginKey === pm.pluginKey &&
                                    r.mentionId === pm.mentionId &&
                                    r.itemId === pm.itemId
                                  ),
                              ),
                            }));
                          } else {
                            setTags((prev) => prev.filter((tg) => tg.id !== tag.id));
                          }
                          chipRefs.current.delete(tag.id);
                          setOpenTagId((cur) => (cur === tag.id ? null : cur));
                        }}
                      />
                    ))}
                  </div>
                )}

                {pendingImages.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 px-2 pt-2">
                    {pendingImages.map((img, i) => (
                      <div
                        key={img.id}
                        className="composer-tag-in group relative h-14 w-14 shrink-0 overflow-hidden rounded-lg border border-edge bg-surface shadow-xs transition-shadow hover:shadow-md"
                      >
                        <button
                          type="button"
                          onClick={() => setPendingImagePreviewIdx(i)}
                          title={img.name}
                          aria-label={img.name}
                          className="block h-full w-full cursor-zoom-in"
                        >
                          <img
                            src={img.dataUrl}
                            alt={img.name}
                            draggable={false}
                            className="h-full w-full object-cover"
                          />
                          <span
                            aria-hidden="true"
                            className="pointer-events-none absolute inset-0 hidden items-center justify-center bg-black/35 text-white group-hover:flex"
                          >
                            <IconArrowsMaximize size={14} />
                          </span>
                        </button>
                        <button
                          type="button"
                          onClick={() => removePendingImage(img.id)}
                          aria-label={t("chat.removeImageName", { name: img.name })}
                          className={cn(
                            "absolute right-0.5 top-0.5 z-10 items-center justify-center rounded-full bg-black/70 text-white transition-colors hover:bg-black/85",
                            isElectron ? "hidden h-5 w-5 group-hover:flex" : "flex h-6 w-6",
                          )}
                        >
                          <IconX size={12} />
                        </button>
                      </div>
                    ))}
                    {pendingImagePreviewIdx !== null &&
                      pendingImagePreviewIdx < pendingImageMediaItems.length && (
                        <MediaLightbox
                          items={pendingImageMediaItems}
                          index={pendingImagePreviewIdx}
                          onNavigate={setPendingImagePreviewIdx}
                          onClose={() => setPendingImagePreviewIdx(null)}
                        />
                      )}
                  </div>
                )}

                <RenderErrorBoundary>
                  <ComposerEditor
                    ref={editorRef}
                    editable={!saving}
                    enterInsertsNewline
                    placeholder={t("automation.promptPlaceholder")}
                    onChange={handleEditorChange}
                    onEnter={() => void handleSave(false)}
                    onPromotePaste={handlePromotePaste}
                    shouldPromotePaste={(text) =>
                      !pastePlainText && shouldPromoteToTag(text, pasteTagThresholdChars)
                    }
                    onPasteFiles={handlePasteFiles}
                    className={cn(
                      isElectron ? "px-5 pt-3.5" : "px-3 pt-2",
                      "text-sm leading-relaxed text-content",
                      (visibleTags.length > 0 || pendingImages.length > 0) && "pt-1.5",
                    )}
                  />
                </RenderErrorBoundary>

                {showError && !hasComposerContent && (
                  <span className="px-5 pb-1 text-[11px] text-danger">
                    {t("automation.editorPromptRequired")}
                  </span>
                )}

                {/* Exact ChatPane composer-action-row reusing ComposerToolbar + ProviderDropdown (send button hidden) */}
                <div
                  ref={composerActionRowRef}
                  className={cn(
                    "composer-action-row flex flex-nowrap items-center justify-between",
                    isElectron ? "gap-2 px-3.5 pb-2.5 pt-1" : "gap-1 px-2.5 pb-1.5 pt-0.5",
                  )}
                >
                  <div className="composer-chips flex min-w-0 flex-1 items-center gap-1">
                    <ComposerToolbar
                      layout="pill"
                      compact={composerTier >= 1}
                      keepModelLabel={composerTier === 1}
                      hideModelEffort={composerHideEffort}
                      attachDisabled={saving}
                      onPickFiles={openAttachPicker}
                      onPickImages={() => void handlePickImages()}
                      onPickSessions={openSessionRefPicker}
                      onSlashCommand={() => insertTriggerChar("/")}
                      controller={{
                        providerId: form.providerId,
                        model: form.model,
                        customModelId: form.customModelId,
                        effort: form.effort,
                        onEffortChange: (effort) => setForm((f) => ({ ...f, effort })),
                        antigravityAccountId: form.antigravityAccountId,
                        onAccountChange: (nextAccountId) =>
                          setForm((f) => {
                            const accKey = nextAccountId ?? antigravityActiveAccountId ?? "default";
                            const cached = antigravityModelsByAccount[accKey];
                            const hasModel =
                              cached && cached.models.length > 0
                                ? cached.models.some((m) => m.id === f.model)
                                : true;
                            const nextModel = hasModel ? f.model : "default";
                            const levels = resolveEffortLevels({
                              providerLevels: draftProvider?.capabilities.thinkingLevels,
                              customModels,
                              customModelId: f.customModelId,
                              model: nextModel,
                              providerId: f.providerId,
                              piModelMaps,
                              opencodeModelVariants,
                              antigravityModelVariants:
                                cached?.variants ?? antigravityModelVariants,
                            });
                            return {
                              ...f,
                              antigravityAccountId: nextAccountId,
                              model: nextModel,
                              effort: coerceEffortValue(f.effort, levels),
                            };
                          }),
                        nudgePulse: modelNudgePulse,
                        allowManage: true,
                        onPickModel: (customModelId, modelId) =>
                          setForm((f) => {
                            const accKey =
                              f.antigravityAccountId ?? antigravityActiveAccountId ?? "default";
                            const agyVariants =
                              f.providerId === "antigravity-acp"
                                ? (antigravityModelsByAccount[accKey]?.variants ??
                                    antigravityModelVariants)
                                : antigravityModelVariants;
                            const levels = resolveEffortLevels({
                              providerLevels: draftProvider?.capabilities.thinkingLevels,
                              customModels,
                              customModelId,
                              model: modelId,
                              providerId: f.providerId,
                              piModelMaps,
                              opencodeModelVariants,
                              antigravityModelVariants: agyVariants,
                            });
                            const switching =
                              f.model !== modelId || f.customModelId !== customModelId;
                            return {
                              ...f,
                              customModelId,
                              model: modelId,
                              effort: switching
                                ? defaultEffortForLevels(levels)
                                : coerceEffortValue(f.effort, levels),
                            };
                          }),
                        permissionMode: form.permissionMode,
                        onPermissionChange: (permissionMode) =>
                          setForm((f) => ({ ...f, permissionMode })),
                        permissionModes: draftPermModes,
                        disabled: saving,
                      }}
                    />
                  </div>

                  {/* Right cluster — identical to ChatPane, with the send button hidden */}
                  <div className="ml-auto flex shrink-0 items-center gap-1">
                    <ProviderDropdown
                      compact={composerTier >= 1}
                      controller={{
                        providerId: form.providerId,
                        onChange: switchProvider,
                        disabled: saving,
                      }}
                    />
                  </div>
                </div>
              </div>
            </div>

            {form.providerId === "antigravity-acp" && (
              <AntigravityUsageBar
                accountIdOverride={form.antigravityAccountId}
                modelOverride={form.model}
              />
            )}
          </div>

          {/* Per-task outbound webhook notification toggle & channel selector */}
          <AutomationWebhookSection
            value={form.webhookConfig}
            onChange={(webhookConfig) => setForm((f) => ({ ...f, webhookConfig }))}
          />

          {/* Quiet notices only when needed: offline plugins or legacy whole-plugin refs */}
          {(offlinePlugins.length > 0 || legacyWholePlugins.length > 0) && (
            <div className="flex flex-col gap-1.5 pt-0.5">
              {legacyWholePlugins.map((ref) => {
                const online = enabledPluginKeys.has(ref.pluginKey);
                return (
                  <div
                    key={pluginRefKey(ref)}
                    className="flex items-center justify-between gap-3 rounded-xl border border-edge/70 bg-surface px-3 py-2"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span
                        className={cn(
                          "inline-flex shrink-0 items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-semibold",
                          online
                            ? "border-info/30 bg-info/10 text-info"
                            : "border-warning/35 bg-warning/10 text-warning",
                        )}
                      >
                        {online ? <IconPuzzle size={11} /> : <IconAlertTriangle size={11} />}
                        {formatPluginRefLabel(ref)}
                      </span>
                      <span className="truncate text-[11.5px] text-content-subtle">
                        {t("automation.pluginWholeDesc")}
                        {!online && ` · ${t("automation.pluginOfflineWarn")}`}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => removePluginRef(ref)}
                      className="shrink-0 rounded-md p-1 text-content-subtle hover:bg-surface-hover hover:text-danger"
                    >
                      <IconX size={13} />
                    </button>
                  </div>
                );
              })}
              {offlinePlugins
                .filter((r) => r.mode === "item")
                .map((ref) => (
                  <div
                    key={pluginRefKey(ref)}
                    className="flex items-center justify-between gap-2 rounded-xl border border-warning/35 bg-warning/10 px-3 py-1.5 text-[11.5px] text-warning"
                  >
                    <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
                      <IconAlertTriangle size={12} className="shrink-0" />
                      <span className="truncate">
                        {formatPluginRefLabel(ref)} · {t("automation.pluginOfflineWarn")}
                      </span>
                    </span>
                    <button
                      type="button"
                      onClick={() => removePluginRef(ref)}
                      className="shrink-0 rounded p-0.5 hover:bg-warning/20"
                    >
                      <IconX size={12} />
                    </button>
                  </div>
                ))}
            </div>
          )}
        </div>
      </div>

      {/* Dedicated sticky workbench action footer (outside the composer card) */}
      <div className="flex shrink-0 items-center justify-end gap-2 border-t border-edge/70 bg-surface px-5 py-3">
        <button
          type="button"
          onClick={onCancel}
          disabled={saving}
          className="inline-flex h-8 items-center rounded-lg border border-edge bg-surface px-3.5 text-xs font-medium text-content-muted transition-colors hover:bg-surface-hover hover:text-content disabled:cursor-not-allowed disabled:opacity-50"
        >
          {t("common.cancel")}
        </button>
        <button
          type="button"
          disabled={saving || !hasComposerContent || !projectOk}
          onClick={() => void handleSave(true)}
          className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-edge bg-surface px-3.5 text-xs font-medium text-content transition-colors hover:border-accent/45 hover:bg-surface-hover hover:text-accent disabled:cursor-not-allowed disabled:opacity-50"
        >
          <IconPlayerPlay size={12} />
          <span>{t("automation.saveAndRun")}</span>
        </button>
        <button
          type="button"
          disabled={saving || !hasComposerContent || !projectOk}
          onClick={() => void handleSave(false)}
          className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-accent px-4 text-xs font-semibold text-surface shadow-xs transition-all hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <IconCheck size={13} />
          <span>{t("automation.saveTask")}</span>
        </button>
      </div>

      {/* Content-tag preview popover (identical to ChatPane) */}
      {openTagId &&
        tagAnchorRect &&
        (() => {
          const activeTag = tags.find((tg) => tg.id === openTagId);
          return activeTag ? (
            <TagPopover
              tag={activeTag}
              anchorRect={tagAnchorRect}
              onClose={() => {
                setOpenTagId(null);
                setTagAnchorRect(null);
              }}
              onExpand={
                activeTag.kind === "paste" ? () => handleExpandTag(activeTag.id) : undefined
              }
            />
          ) : null;
        })()}

      {/* Inline @ Mention Picker — 1:1 identical to ChatPane (drills into @plugin: items + project files) */}
      <FileMentionPicker
        open={pickerKind === "mention"}
        projectPath={project?.path ?? null}
        query={pickerQuery}
        anchorRect={pickerAnchor}
        mode="mention"
        excludePaths={form.filePaths}
        onPick={handleMentionPickFiles}
        onSelectPluginPrefix={handleSelectPluginPrefix}
        onPickPluginMention={handlePickPluginMention}
        onClose={() => {
          triggerStartRef.current = null;
          setPickerKind(null);
        }}
      />

      {/* Inline / Skill Picker (project-scoped skills) */}
      <SlashCommandPicker
        open={pickerKind === "slash"}
        query={pickerQuery}
        skills={projectSkills}
        anchorRect={pickerAnchor}
        busy={false}
        showBuiltIns={false}
        onPickSkill={handlePickSkill}
        onPickCommand={() => setPickerKind(null)}
        onClose={() => {
          triggerStartRef.current = null;
          setPickerKind(null);
        }}
      />

      {/* "+" Attach-Mode File Picker (with dedicated search input & multi-select, matching ChatPane) */}
      <FileMentionPicker
        open={attachPickerOpen}
        projectPath={project?.path ?? null}
        query=""
        anchorRect={attachAnchor}
        mode="attach"
        excludePaths={form.filePaths}
        onPick={handleAttachPickFiles}
        onClose={() => setAttachPickerOpen(false)}
      />

      {/* "+" Historical-Session Reference Picker (identical to ChatPane) */}
      <SessionReferencePicker
        open={sessionRefPickerOpen}
        projectId={form.projectId}
        currentSessionId={null}
        anchorRect={sessionRefAnchor}
        excludeSessionIds={tags
          .filter((tg) => tg.kind === "session" && tg.sessionMeta?.sessionId)
          .map((tg) => tg.sessionMeta!.sessionId)}
        onPick={handleSessionRefPick}
        onClose={() => setSessionRefPickerOpen(false)}
      />
    </div>
  );
}

/** Quiet project switcher chip matching ChatPane's SessionDirectoryChip visual style. */
function ProjectPickerChip({
  projects,
  projectColors,
  selectedId,
  onSelect,
}: {
  projects: ReadonlyArray<Project>;
  projectColors: Record<string, string>;
  selectedId: string | null;
  onSelect: (projectId: string) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const popupRef = useRef<HTMLDivElement>(null);
  useSuppressBrowserView(open, popupRef);

  const current = projects.find((p) => p.id === selectedId) ?? projects[0] ?? null;
  if (!current) return null;

  return (
    <Menu.Root open={open} onOpenChange={setOpen}>
      <Menu.Trigger
        className={cn(
          "inline-flex max-w-[220px] select-none items-center gap-1.5 rounded-md px-2 py-1 text-xs outline-none transition-colors duration-100",
          "text-content-muted hover:bg-surface-hover hover:text-content",
        )}
        title={current.path}
      >
        <span
          className="flex h-3 w-3 shrink-0 items-center justify-center rounded-[3px] text-[7px] font-bold text-white"
          style={{ backgroundColor: projectDisplayColor(current, projectColors) }}
          aria-hidden
        >
          {projectInitial(current.name)}
        </span>
        <span className="truncate font-medium">{current.name}</span>
        <IconChevronDown size={12} className="shrink-0 opacity-60" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner
          side="bottom"
          align="start"
          sideOffset={4}
          collisionPadding={{ top: 12, right: 8, bottom: 12, left: 8 }}
          className="z-50"
        >
          <Menu.Popup
            ref={popupRef}
            className={cn(
              "z-50 flex max-h-[min(var(--available-height,calc(100dvh-24px)),320px)] min-w-[220px] max-w-[calc(100vw-16px)] origin-top-left flex-col overflow-hidden rounded-lg border border-edge bg-surface py-1 shadow-2xl",
              "data-[ending-style]:scale-95 data-[ending-style]:opacity-0",
              "data-[starting-style]:scale-95 data-[starting-style]:opacity-0",
              "transition-[transform,opacity] duration-100",
            )}
          >
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
              {projects.map((p) => {
                const active = p.id === current.id;
                return (
                  <Menu.Item
                    key={p.id}
                    onClick={() => onSelect(p.id)}
                    className={cn(
                      "flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs outline-none select-none",
                      "data-[highlighted]:bg-surface-muted",
                      active ? "text-accent" : "text-content-muted",
                    )}
                    title={p.path}
                  >
                    <span
                      className="flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded text-[8px] font-bold text-white"
                      style={{ backgroundColor: projectDisplayColor(p, projectColors) }}
                      aria-hidden
                    >
                      {projectInitial(p.name)}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{p.name}</span>
                    {p.group && !active && (
                      <span className="shrink-0 text-[9px] text-content-subtle/70">{p.group}</span>
                    )}
                    {active && <IconCheck size={13} className="shrink-0" />}
                  </Menu.Item>
                );
              })}
            </div>
            <div className="shrink-0 border-t border-edge/50 px-3 py-1 text-[10px] text-content-subtle">
              {t("automation.metaProject")}
            </div>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}
