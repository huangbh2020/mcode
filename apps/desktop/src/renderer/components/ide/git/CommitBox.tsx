import { useLayoutEffect, useRef, useState } from "react";
import { Menu } from "@base-ui/react/menu";
import { api } from "@renderer/lib/api.js";
import { cn } from "@renderer/lib/cn.js";
import { browserUuid } from "@renderer/lib/uuid.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { Button, Dialog } from "@renderer/components/ui/index.js";
import {
  IconArrowUp,
  IconCheck,
  IconChevronDown,
  IconGitCommit,
  IconLoader2,
  IconMaximize,
  IconPlayerStop,
  IconRefresh,
  IconSparkles,
} from "@renderer/lib/icons.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import type { CommitMode } from "./types.js";

const GIT_LAST_COMMIT_MODE_KEY = "mcode.git.lastCommitMode";

function getInitialCommitMode(): CommitMode {
  try {
    const saved = localStorage.getItem(GIT_LAST_COMMIT_MODE_KEY);
    if (saved === "commit" || saved === "push" || saved === "sync") {
      return saved;
    }
  } catch {
    /* ignore */
  }
  return "commit";
}

export function CommitBox({
  repoPath,
  hasStaged,
  hasUnstaged,
  hasConflicts,
  disabled,
  busy,
  onCommit,
  onError,
}: {
  repoPath: string;
  hasStaged: boolean;
  hasUnstaged: boolean;
  hasConflicts: boolean;
  disabled: boolean;
  busy: boolean;
  /** Called with the commit message and mode. Returns `true` when the commit
   *  succeeded so the box clears its draft; `false` keeps the text intact. */
  onCommit: (message: string, mode: CommitMode, autoStageAll: boolean) => Promise<boolean>;
  onError: (msg: string | null) => void;
}) {
  const { t } = useI18n();
  const commitGenModel = useSessionStore((s) => s.commitGenModel);
  const commitGenPrompt = useSessionStore((s) => s.commitGenPrompt);
  const setSettingsOpen = useSessionStore((s) => s.setSettingsOpen);

  // Kept local inside CommitBox so typing never re-renders the entire file list.
  const [value, setValue] = useState("");
  const [commitMode, setCommitMode] = useState<CommitMode>(getInitialCommitMode);
  const [generating, setGenerating] = useState(false);
  const cancelledRef = useRef(false);
  const genRequestIdRef = useRef<string | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);

  const autoStageAll = !hasStaged && hasUnstaged;
  const canCommit =
    !!value.trim() && !disabled && !hasConflicts && (hasStaged || hasUnstaged);

  const firstLineLength = value.split("\n")[0]?.length ?? 0;

  const submitCommit = async (mode: CommitMode) => {
    const trimmed = value.trim();
    if (!trimmed || disabled || hasConflicts || (!hasStaged && !hasUnstaged)) return;
    const ok = await onCommit(trimmed, mode, autoStageAll);
    if (ok) setValue("");
  };

  const handleSelectMode = (mode: CommitMode) => {
    setCommitMode(mode);
    try {
      localStorage.setItem(GIT_LAST_COMMIT_MODE_KEY, mode);
    } catch {
      /* ignore */
    }
    // If a valid message is ready, execute immediately; otherwise simply switch
    // the default mode so the user can pre-select before writing.
    if (canCommit) {
      void submitCommit(mode);
    }
  };

  // Auto-grow textarea up to MAX_ROWS
  const taRef = useRef<HTMLTextAreaElement>(null);
  const [overflowed, setOverflowed] = useState(false);
  const MAX_ROWS = 3;
  useLayoutEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    const lineHeight = parseFloat(getComputedStyle(ta).lineHeight) || 18;
    const contentRows = Math.round(ta.scrollHeight / lineHeight);
    const visibleRows = Math.min(Math.max(contentRows, 1), MAX_ROWS);
    ta.style.height = `${Math.max(visibleRows * lineHeight, 36)}px`;
    setOverflowed(contentRows > MAX_ROWS);
  }, [value]);

  const handleGenerate = async () => {
    if (generating || disabled) return;
    if (!commitGenModel) {
      setSettingsOpen(true, "git");
      return;
    }
    let customModelId: string | null = null;
    let customModelRole: string | null = null;
    const colonIdx = commitGenModel.lastIndexOf(":");
    if (colonIdx > 0) {
      customModelId = commitGenModel.slice(0, colonIdx);
      customModelRole = commitGenModel.slice(colonIdx + 1);
    } else {
      customModelId = commitGenModel;
    }
    if (!customModelId) return;

    setGenerating(true);
    onError(null);
    cancelledRef.current = false;
    const requestId = browserUuid();
    genRequestIdRef.current = requestId;
    try {
      const res = await api.git.generateCommitMessage({
        repoPath,
        customModelId,
        customModelRole,
        prompt: commitGenPrompt,
        requestId,
        // When nothing is staged yet, generate from the whole working tree so
        // the user can use AI commit messages seamlessly before staging.
        scope: hasStaged ? "staged" : "worktree",
      });
      if (cancelledRef.current) return;
      if (res.ok && res.message) {
        setValue(res.message);
      } else {
        // Surface failure in the error banner — NEVER overwrite the commit
        // message textarea with an error string.
        onError(res.error ?? t("ide.git.genFailed"));
      }
    } catch (err) {
      if (!cancelledRef.current) {
        onError((err as Error).message || t("ide.git.genFailed"));
      }
    } finally {
      genRequestIdRef.current = null;
      setGenerating(false);
    }
  };

  const handleCancelGenerate = () => {
    cancelledRef.current = true;
    const id = genRequestIdRef.current;
    if (id) void api.git.cancelGenerateCommitMessage({ requestId: id });
    setGenerating(false);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && canCommit) {
      e.preventDefault();
      void submitCommit(commitMode);
    }
  };

  const primaryLabel = autoStageAll
    ? commitMode === "push"
      ? t("ide.git.stageAndCommitPush")
      : commitMode === "sync"
        ? t("ide.git.stageAndCommitSync")
        : t("ide.git.stageAndCommit")
    : commitMode === "push"
      ? t("ide.git.commitAndPush")
      : commitMode === "sync"
        ? t("ide.git.commitAndSync")
        : t("ide.git.commit");

  return (
    <div className="mb-2 space-y-1.5">
      <div className="relative">
        <textarea
          ref={taRef}
          rows={1}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={t("ide.git.commitPlaceholder")}
          disabled={disabled || generating}
          className="min-h-[36px] w-full resize-none rounded-md border border-edge-input bg-surface py-1 pl-2 pr-14 [font-size:var(--right-panel-font-size)] leading-relaxed text-content outline-none focus:border-accent disabled:opacity-50"
        />
        <div className="absolute right-1 top-1 flex items-center gap-0.5">
          <button
            type="button"
            onClick={() => (generating ? handleCancelGenerate() : void handleGenerate())}
            disabled={disabled || (!hasStaged && !hasUnstaged && !!commitGenModel)}
            title={
              !commitGenModel
                ? t("ide.git.configureGenModel")
                : generating
                  ? t("ide.git.stopGenerate")
                  : t("ide.git.generateHint")
            }
            className={cn(
              "group/generate flex h-5 w-5 items-center justify-center rounded transition-colors disabled:opacity-40",
              commitGenModel
                ? "text-content-subtle hover:bg-surface-hover hover:text-accent"
                : "text-content-subtle/50 hover:bg-surface-hover hover:text-content-muted",
            )}
          >
            {generating ? (
              <>
                <IconLoader2 size={12} className="animate-spin group-hover/generate:hidden" />
                <IconPlayerStop size={12} className="hidden group-hover/generate:block" />
              </>
            ) : (
              <IconSparkles size={12} />
            )}
          </button>
          {overflowed && (
            <button
              type="button"
              onClick={() => setPreviewOpen(true)}
              title={t("ide.git.expandEdit")}
              className="flex h-5 w-5 items-center justify-center rounded text-content-subtle transition-colors hover:bg-surface-hover hover:text-content"
            >
              <IconMaximize size={12} />
            </button>
          )}
        </div>
      </div>

      {/* Contextual hints: subject-line length or auto-stage notice */}
      {(firstLineLength > 50 || autoStageAll) && (
        <div className="flex items-center justify-between gap-2 px-0.5 [font-size:var(--rp-fs-xxs)]">
          {autoStageAll ? (
            <span className="truncate text-content-subtle">
              {t("ide.git.stageAllBeforeCommitHint")}
            </span>
          ) : (
            <span />
          )}
          {firstLineLength > 50 && (
            <span
              className={cn(
                "shrink-0 font-mono tabular-nums",
                firstLineLength > 72 ? "text-warning font-medium" : "text-content-subtle",
              )}
            >
              {t("ide.git.subjectLengthHint", { n: firstLineLength })}
            </span>
          )}
        </div>
      )}

      {/* Commit split button */}
      <div className="flex overflow-hidden rounded-md">
        <button
          type="button"
          onClick={() => void submitCommit(commitMode)}
          disabled={!canCommit}
          className="flex flex-1 items-center justify-center gap-1 bg-accent px-2 py-1 [font-size:var(--right-panel-font-size)] text-surface transition-colors hover:brightness-110 disabled:cursor-not-allowed disabled:bg-surface-hover disabled:text-content-subtle"
        >
          {busy ? (
            <IconLoader2 size={11} className="animate-spin" />
          ) : commitMode === "push" ? (
            <IconArrowUp size={11} />
          ) : commitMode === "sync" ? (
            <IconRefresh size={11} />
          ) : (
            <IconGitCommit size={11} />
          )}
          {primaryLabel}
        </button>
        <Menu.Root>
          <Menu.Trigger
            disabled={disabled}
            className={cn(
              "flex items-center border-l px-1.5 transition-colors disabled:cursor-not-allowed disabled:opacity-50",
              canCommit
                ? "border-surface/20 bg-accent text-surface hover:brightness-110"
                : "border-edge bg-surface-hover text-content-muted hover:text-content",
            )}
          >
            <IconChevronDown size={12} />
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Positioner side="top" align="end" sideOffset={4}>
              <Menu.Popup
                className={cn(
                  "z-50 min-w-[160px] rounded-md border border-edge bg-surface py-1 shadow-2xl",
                  "data-[ending-style]:scale-95 data-[ending-style]:opacity-0",
                  "data-[starting-style]:scale-95 data-[starting-style]:opacity-0",
                  "transition-[transform,opacity] duration-100",
                )}
              >
                <Menu.Item
                  onClick={() => handleSelectMode("commit")}
                  className={cn(
                    "flex w-full items-center justify-between px-3 py-1.5 text-left [font-size:var(--right-panel-font-size)] outline-none select-none data-[highlighted]:bg-surface-muted",
                    commitMode === "commit" ? "font-medium text-accent" : "text-content-muted",
                  )}
                >
                  <span className="flex items-center gap-2">
                    <IconGitCommit size={12} />
                    {t("ide.git.commit")}
                  </span>
                  {commitMode === "commit" && <IconCheck size={12} className="shrink-0" />}
                </Menu.Item>
                <Menu.Item
                  onClick={() => handleSelectMode("push")}
                  className={cn(
                    "flex w-full items-center justify-between px-3 py-1.5 text-left [font-size:var(--right-panel-font-size)] outline-none select-none data-[highlighted]:bg-surface-muted",
                    commitMode === "push" ? "font-medium text-accent" : "text-content-muted",
                  )}
                >
                  <span className="flex items-center gap-2">
                    <IconArrowUp size={12} />
                    {t("ide.git.commitAndPush")}
                  </span>
                  {commitMode === "push" && <IconCheck size={12} className="shrink-0" />}
                </Menu.Item>
                <Menu.Item
                  onClick={() => handleSelectMode("sync")}
                  className={cn(
                    "flex w-full items-center justify-between px-3 py-1.5 text-left [font-size:var(--right-panel-font-size)] outline-none select-none data-[highlighted]:bg-surface-muted",
                    commitMode === "sync" ? "font-medium text-accent" : "text-content-muted",
                  )}
                >
                  <span className="flex items-center gap-2">
                    <IconRefresh size={12} />
                    {t("ide.git.commitAndSync")}
                  </span>
                  {commitMode === "sync" && <IconCheck size={12} className="shrink-0" />}
                </Menu.Item>
              </Menu.Popup>
            </Menu.Positioner>
          </Menu.Portal>
        </Menu.Root>
      </div>

      {/* Expanded edit dialog */}
      <Dialog.Root open={previewOpen} onOpenChange={setPreviewOpen}>
        <Dialog.Portal>
          <Dialog.Backdrop />
          <Dialog.Popup className="w-[480px] max-w-[90vw] p-4">
            <Dialog.Title>{t("ide.git.editCommitTitle")}</Dialog.Title>
            <Dialog.Description className="mt-1">{t("ide.git.editCommitDesc")}</Dialog.Description>
            <textarea
              value={value}
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={handleKeyDown}
              rows={10}
              autoFocus
              className="mt-3 w-full resize-y rounded-md border border-edge-input bg-surface px-2.5 py-1.5 text-xs leading-relaxed text-content outline-none focus:border-accent"
            />
            <div className="mt-3 flex justify-end gap-2">
              <Button variant="ghost" size="sm" onClick={() => setPreviewOpen(false)}>
                {t("ide.git.done")}
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={!canCommit}
                onClick={() => {
                  setPreviewOpen(false);
                  void submitCommit(commitMode);
                }}
              >
                {commitMode === "push" ? (
                  <IconArrowUp size={12} />
                ) : commitMode === "sync" ? (
                  <IconRefresh size={12} />
                ) : (
                  <IconGitCommit size={12} />
                )}
                {primaryLabel}
              </Button>
            </div>
            <Dialog.Close />
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}
