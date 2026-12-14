import { useCallback, useEffect, useRef, useState } from "react";
import Editor from "@monaco-editor/react";
import type { editor } from "monaco-editor";
// Monaco worker config (local instance, no CDN). Must run before any <Editor>
// mounts. See monacoSetup.ts. Same side-effect import as FileEditor - since
// PlanViewer can render without FileEditor ever mounting (plan tab active,
// no file open), we need the worker setup here too.
import "@renderer/lib/monacoSetup.js";
import { cn } from "@renderer/lib/cn.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { useMonacoTheme } from "@renderer/lib/monacoHelpers.js";
import { isEditableTarget } from "@renderer/lib/shortcuts.js";
import {
  IconClipboard,
  IconPencil,
  IconCheck,
  IconX,
  IconDeviceFloppy,
  IconEye,
  IconBook2,
  IconSourceCode,
} from "@renderer/lib/icons.js";
import { Markdown } from "./Markdown.js";
import { WysiwygMarkdownEditor } from "../ide/markdown/WysiwygMarkdownEditor.js";

/**
 * Plan content viewer rendered in the center-pane editor column (replacing
 * FileEditor when a plan is being viewed). Shows the full plan markdown in a
 * scrollable reading view with a header bar containing the title + actions.
 *
 * Modes:
 *  - "read" (default): renders the plan markdown via <Markdown>.
 *  - "wysiwyg": Typora/Feishu-style WYSIWYG Markdown editor.
 *  - "source": raw Monaco Markdown editor.
 *
 * Switching between "wysiwyg" and "source" shares the in-memory `draft` string
 * without losing edits. Saving (Ctrl+S or 保存) writes back to the plan store.
 */

const PLAN_EDITOR_PATH = "__plan__.md";

type PlanViewMode = "read" | "wysiwyg" | "source";

export function PlanViewer({
  plan,
  sessionId,
  isApprovalPending,
  onClose,
}: {
  plan: string;
  sessionId: string;
  /** True when an ExitPlanMode approval is pending - saving in edit mode
   *  stages the draft for the approval sheet instead of just updating the
   *  local view. */
  isApprovalPending: boolean;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [mode, setMode] = useState<PlanViewMode>("read");
  const editing = mode !== "read";
  // Bumped whenever entering WYSIWYG mode so the editor hydrates from `draft`.
  const [wysiwygMountKey, setWysiwygMountKey] = useState(0);
  // The in-progress edit text. Re-seeded from `plan` whenever editing opens or
  // the upstream plan text changes while in read mode.
  const [draft, setDraft] = useState(plan);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const editorRef = useRef<editor.IStandaloneCodeEditor | null>(null);

  const updatePlanDrawerPlan = useSessionStore((s) => s.updatePlanDrawerPlan);
  const setPlanApprovalDraft = useSessionStore((s) => s.setPlanApprovalDraft);

  const projectPath = useSessionStore((s) => {
    let pid: string | undefined;
    for (const list of Object.values(s.sessionsByProject)) {
      const found = list?.find((x) => x.id === sessionId);
      if (found) {
        pid = found.projectId;
        break;
      }
    }
    if (!pid) pid = s.pinnedSessions.find((x) => x.id === sessionId)?.projectId;
    if (!pid) return null;
    return s.projects.find((p) => p.id === pid)?.path ?? null;
  });

  const theme = useMonacoTheme();

  // Keep the draft in sync with upstream plan while NOT editing.
  useEffect(() => {
    if (!editing) setDraft(plan);
  }, [plan, editing]);

  const dirty = editing && draft !== plan;

  const commitSave = useCallback(
    (nextText?: string) => {
      const value = nextText ?? draftRef.current;
      if (nextText !== undefined) {
        setDraft(nextText);
        draftRef.current = nextText;
      }
      setSaveState("saving");
      try {
        updatePlanDrawerPlan(sessionId, value);
        if (isApprovalPending) {
          setPlanApprovalDraft(sessionId, value);
        }
        setSaveState("saved");
        if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
        saveTimerRef.current = setTimeout(() => setSaveState("idle"), 1500);
      } catch {
        setSaveState("error");
      }
    },
    [sessionId, isApprovalPending, updatePlanDrawerPlan, setPlanApprovalDraft],
  );
  const commitSaveRef = useRef(commitSave);
  commitSaveRef.current = commitSave;

  const handleEditorMount = useCallback(
    (editor_: editor.IStandaloneCodeEditor, monaco: typeof import("monaco-editor")) => {
      editorRef.current = editor_;
      editor_.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
        commitSaveRef.current();
      });
    },
    [],
  );

  const enterEdit = useCallback(() => {
    setDraft(plan);
    draftRef.current = plan;
    setWysiwygMountKey((k) => k + 1);
    setMode("wysiwyg");
  }, [plan]);

  const cancelEdit = useCallback(() => {
    setDraft(plan);
    draftRef.current = plan;
    setMode("read");
  }, [plan]);

  const switchEditSubMode = useCallback((next: "wysiwyg" | "source") => {
    if (next === "wysiwyg") setWysiwygMountKey((k) => k + 1);
    setMode(next);
  }, []);

  // Esc closes the plan view ONLY in read mode when no editable target,
  // dialog, or menu owns focus. Never hijack Esc while editing — pressing Esc
  // to dismiss a slash menu, link popover, or Monaco Ctrl+F must NEVER
  // silently discard unsaved edits.
  useEffect(() => {
    if (editing) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (isEditableTarget(e.target)) return;
      if (document.querySelector('[role="dialog"], [role="menu"]')) return;
      e.preventDefault();
      onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [editing, onClose]);

  useEffect(() => {
    return () => {
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    };
  }, []);

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Header - sticky title bar with edit / save / close actions. */}
      <div className="flex h-9 shrink-0 items-center gap-1.5 border-b border-edge-panel px-3">
        <IconClipboard size={15} className="shrink-0 text-content-subtle" />
        <span className="text-xs font-semibold text-content">{t("chat.planViewer.title")}</span>
        {isApprovalPending && (
          <span className="rounded bg-accent/15 px-1.5 py-0.5 text-[10px] font-medium text-accent">
            {t("chat.plan.pendingReview")}
          </span>
        )}
        <div className="ml-auto flex items-center gap-1">
          {editing ? (
            <>
              {/* WYSIWYG / Source switcher sharing live draft */}
              <div className="mr-1 inline-flex h-6 items-center rounded-md border border-edge/80 bg-surface p-0.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => switchEditSubMode("wysiwyg")}
                  title={t("ide.mdWysiwyg.modeWysiwygHint")}
                  className={cn(
                    "inline-flex h-5 items-center gap-1 rounded px-1.5 transition-colors",
                    mode === "wysiwyg"
                      ? "bg-surface-muted font-medium text-content shadow-2xs"
                      : "text-content-subtle hover:text-content",
                  )}
                >
                  <IconBook2 size={12} />
                  <span>{t("ide.mdWysiwyg.modeWysiwyg")}</span>
                </button>
                <button
                  type="button"
                  onClick={() => switchEditSubMode("source")}
                  title={t("ide.mdWysiwyg.modeSourceHint")}
                  className={cn(
                    "inline-flex h-5 items-center gap-1 rounded px-1.5 transition-colors",
                    mode === "source"
                      ? "bg-surface-muted font-medium text-content shadow-2xs"
                      : "text-content-subtle hover:text-content",
                  )}
                >
                  <IconSourceCode size={12} />
                  <span>{t("ide.mdWysiwyg.modeSource")}</span>
                </button>
              </div>
              <button
                type="button"
                onClick={cancelEdit}
                title={t("chat.planViewer.cancelEdit")}
                aria-label={t("chat.planViewer.cancelEdit")}
                className={cn(
                  "inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11px] text-content-muted transition-colors",
                  "hover:bg-surface-muted hover:text-content",
                )}
              >
                <IconX size={13} />
                {t("common.cancel")}
              </button>
              <button
                type="button"
                onClick={() => commitSave()}
                disabled={!dirty}
                title={dirty ? t("chat.planViewer.saveTitle") : t("chat.planViewer.noChanges")}
                aria-label={t("common.save")}
                className={cn(
                  "inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11px] transition-colors",
                  dirty
                    ? "bg-accent/15 text-accent hover:bg-accent/25"
                    : "text-content-subtle",
                )}
              >
                <IconDeviceFloppy size={13} />
                {t("common.save")}
              </button>
              <button
                type="button"
                onClick={() => {
                  if (dirty) commitSave();
                  setMode("read");
                }}
                title={t("chat.planViewer.finishTitle")}
                aria-label={t("chat.planViewer.finish")}
                className={cn(
                  "inline-flex h-6 w-6 items-center justify-center rounded-md text-content-muted transition-colors",
                  "hover:bg-surface-muted hover:text-content",
                )}
              >
                <IconEye size={14} />
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={enterEdit}
              title={t("chat.plan.editPlan")}
              aria-label={t("chat.plan.editPlan")}
              className={cn(
                "inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11px] text-content-muted transition-colors",
                "hover:bg-surface-muted hover:text-content",
              )}
            >
              <IconPencil size={13} />
              {t("common.edit")}
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            title={t("chat.planViewer.close")}
            aria-label={t("chat.planViewer.close")}
            className={cn(
              "inline-flex h-6 w-6 items-center justify-center rounded-md text-content-muted transition-colors",
              "hover:bg-surface-muted hover:text-content",
            )}
          >
            <IconX size={15} />
          </button>
        </div>
      </div>
      {/* Body - WYSIWYG editor, Monaco source editor, or rendered read view. */}
      <div className="relative min-h-0 flex-1">
        {mode === "wysiwyg" ? (
          <WysiwygMarkdownEditor
            key={`plan-wysiwyg:${sessionId}:${wysiwygMountKey}`}
            initialContent={draft}
            projectPath={projectPath}
            dirty={dirty}
            saveState={saveState}
            compact
            onChange={(md) => {
              setDraft(md);
              draftRef.current = md;
            }}
            onSave={(md) => commitSave(md)}
          />
        ) : mode === "source" ? (
          <Editor
            height="100%"
            path={PLAN_EDITOR_PATH}
            language="markdown"
            value={draft}
            theme={theme}
            onChange={(value) => {
              const next = value ?? "";
              setDraft(next);
              draftRef.current = next;
            }}
            onMount={handleEditorMount}
            loading={<div className="text-[11px] text-content-subtle">{t("chat.planViewer.loading")}</div>}
            options={{
              minimap: { enabled: false },
              fontSize: 12,
              lineNumbers: "on",
              scrollBeyondLastLine: false,
              wordWrap: "on",
              tabSize: 2,
              automaticLayout: true,
              renderWhitespace: "selection",
              scrollbar: { verticalScrollbarSize: 8, horizontalScrollbarSize: 8 },
            }}
          />
        ) : (
          <div className="h-full overflow-auto p-4">
            <div className="prose-plan text-[13px] leading-relaxed text-content">
              <Markdown projectPath={projectPath}>{plan || t("chat.planViewer.empty")}</Markdown>
            </div>
          </div>
        )}
        {/* Save status toast for source mode (WYSIWYG has its own footer indicator). */}
        {mode !== "wysiwyg" && saveState !== "idle" && (
          <div
            className={cn(
              "pointer-events-none absolute bottom-3 right-3 flex items-center gap-1.5 rounded-md px-2 py-1 text-[11px] shadow-sm",
              saveState === "saving" && "bg-surface text-content-muted",
              saveState === "saved" && "bg-accent/15 text-accent",
              saveState === "error" && "bg-danger/15 text-danger",
            )}
          >
            {saveState === "saving" && <IconCheck size={12} />}
            {saveState === "saved" && <IconCheck size={12} />}
            {saveState === "saving" && <span>{t("chat.planViewer.saving")}</span>}
            {saveState === "saved" && <span>{t("chat.planViewer.saved")}</span>}
            {saveState === "error" && <span>{t("chat.planViewer.saveFailed")}</span>}
          </div>
        )}
      </div>
    </div>
  );
}
