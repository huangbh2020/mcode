import { useState, useEffect, useRef, useCallback } from "react";
import { api } from "@renderer/lib/api.js";
import { cn } from "@renderer/lib/cn.js";
import { joinPath, basename } from "@renderer/lib/path.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { openFileInBotRightPanel } from "@renderer/lib/activeFilesWorkspace.js";
import { useToastStore } from "@renderer/stores/toastStore.js";
import { Button, Dialog, MiddleEllipsis } from "@renderer/components/ui/index.js";
import { DiffPane, type DiffNavHandle, type DiffStats } from "./FileEditor.js";
import { loadWorkingFileDiffPair } from "./git/helpers.js";
import {
  IconGitBranch,
  IconGitCommit,
  IconLoader2,
  IconArrowsSplit,
  IconSquare,
  IconX,
  IconAlertTriangle,
  IconTrash,
  IconPlus,
  IconMinus,
  IconChevronUp,
  IconChevronDown,
  IconArrowsMinimize,
  IconArrowsMaximize,
  IconFileCode,
} from "@renderer/lib/icons.js";
import { useI18n } from "@renderer/lib/i18n/index.js";

const SPLIT_MODE_STORAGE_KEY = "mcode.git.diffSplitMode";
const HIDE_UNCHANGED_STORAGE_KEY = "mcode.git.diffHideUnchanged";

function readBoolPref(key: string, fallback: boolean): boolean {
  try {
    const raw = localStorage.getItem(key);
    if (raw === "true") return true;
    if (raw === "false") return false;
  } catch {
    /* ignore */
  }
  return fallback;
}

function writeBoolPref(key: string, val: boolean): void {
  try {
    localStorage.setItem(key, val ? "true" : "false");
  } catch {
    /* ignore */
  }
}

export function GitDiffPreviewPane({ activeRepoPaths }: { activeRepoPaths?: Set<string> }) {
  const { t } = useI18n();
  const selected = useSessionStore((s) => s.selectedGitDiffFile);
  const setSelected = useSessionStore((s) => s.setSelectedGitDiffFile);
  const diffShowLineNumbers = useSessionStore((s) => s.diffShowLineNumbers);
  const setDiffShowLineNumbers = useSessionStore((s) => s.setDiffShowLineNumbers);

  const [splitMode, setSplitMode] = useState<boolean>(() =>
    readBoolPref(SPLIT_MODE_STORAGE_KEY, true),
  );
  const [hideUnchanged, setHideUnchanged] = useState<boolean>(() =>
    readBoolPref(HIDE_UNCHANGED_STORAGE_KEY, false),
  );
  const [loading, setLoading] = useState(false);
  const [before, setBefore] = useState<string>("");
  const [after, setAfter] = useState<string>("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"stage" | "unstage" | "discard" | null>(null);
  const [discardDialogOpen, setDiscardDialogOpen] = useState(false);

  const navRef = useRef<DiffNavHandle | null>(null);
  const [hunkStats, setHunkStats] = useState<DiffStats | null>(null);

  // Watch per-repo git mutations so the live diff refreshes automatically when
  // the user commits / stages / edits externally.
  const repoChangeVersion = useSessionStore((s) =>
    selected ? (s.gitChangeVersionByRepo[selected.repoPath] ?? 0) : 0,
  );

  // Clear stale selection when switching projects (selected repo no longer
  // belongs to the active project's discovered repos).
  useEffect(() => {
    if (!selected || !activeRepoPaths) return;
    if (!activeRepoPaths.has(selected.repoPath)) {
      setSelected(null);
    }
  }, [selected, activeRepoPaths, setSelected]);

  const activeReqRef = useRef(0);

  const loadDiff = useCallback(async () => {
    if (!selected) {
      setBefore("");
      setAfter("");
      setError(null);
      setLoading(false);
      return;
    }

    const reqId = ++activeReqRef.current;
    setLoading(true);
    setError(null);

    try {
      let beforeContent = "";
      let afterContent = "";

      if (selected.source === "history") {
        const res = await api.git.showFile({
          repoPath: selected.repoPath,
          commitHash: selected.commitHash,
          filePath: selected.filePath,
          oldPath: selected.oldPath,
        });
        beforeContent = res.before;
        afterContent = res.after;
      } else {
        const pair = await loadWorkingFileDiffPair(
          selected.repoPath,
          selected.filePath,
          selected.staged,
          { readDiskAfter: true },
        );
        beforeContent = pair.before;
        afterContent = pair.after ?? "";
      }

      if (activeReqRef.current === reqId) {
        setBefore(beforeContent);
        setAfter(afterContent);
      }
    } catch (err) {
      if (activeReqRef.current === reqId) {
        setBefore("");
        setAfter("");
        setError((err as Error).message || t("ide.git.openFileDiffFailed"));
      }
    } finally {
      if (activeReqRef.current === reqId) {
        setLoading(false);
      }
    }
  }, [selected, t]);

  // Reload whenever selection changes OR (for working-tree previews) the repo
  // mutates. History commit blobs are immutable so they ignore repoChangeVersion.
  const reloadToken = selected?.source === "history" ? 0 : repoChangeVersion;
  useEffect(() => {
    void loadDiff();
  }, [loadDiff, reloadToken]);

  const toggleSplitMode = (next: boolean) => {
    setSplitMode(next);
    writeBoolPref(SPLIT_MODE_STORAGE_KEY, next);
  };

  const toggleHideUnchanged = () => {
    setHideUnchanged((prev) => {
      const next = !prev;
      writeBoolPref(HIDE_UNCHANGED_STORAGE_KEY, next);
      return next;
    });
  };

  const handleStage = async () => {
    if (!selected || selected.source === "history" || busy) return;
    setBusy("stage");
    setError(null);
    try {
      const res = await api.git.stage({
        repoPath: selected.repoPath,
        filePaths: [selected.filePath],
      });
      if (res.ok) {
        setSelected({ ...selected, staged: true });
      } else {
        const msg = res.error ?? t("ide.git.stageFailed");
        setError(msg);
        useToastStore.getState().push({ kind: "error", title: t("ide.git.stageFailed"), body: msg });
      }
    } catch (err) {
      const msg = (err as Error).message || t("ide.git.stageFailed");
      setError(msg);
      useToastStore.getState().push({ kind: "error", title: t("ide.git.stageFailed"), body: msg });
    } finally {
      setBusy(null);
    }
  };

  const handleUnstage = async () => {
    if (!selected || selected.source === "history" || busy) return;
    setBusy("unstage");
    setError(null);
    try {
      const res = await api.git.unstage({
        repoPath: selected.repoPath,
        filePaths: [selected.filePath],
      });
      if (res.ok) {
        setSelected({ ...selected, staged: false });
      } else {
        const msg = res.error ?? t("ide.git.unstageFailed");
        setError(msg);
        useToastStore
          .getState()
          .push({ kind: "error", title: t("ide.git.unstageFailed"), body: msg });
      }
    } catch (err) {
      const msg = (err as Error).message || t("ide.git.unstageFailed");
      setError(msg);
      useToastStore.getState().push({ kind: "error", title: t("ide.git.unstageFailed"), body: msg });
    } finally {
      setBusy(null);
    }
  };

  const handleDiscardConfirm = async () => {
    if (!selected || selected.source === "history" || busy) return;
    setBusy("discard");
    setError(null);
    try {
      // Pass repo-relative path so main's untrackedSet matches accurately.
      const res = await api.git.discard({
        repoPath: selected.repoPath,
        filePaths: [selected.filePath],
      });
      if (res.ok) {
        setSelected(null);
      } else {
        const msg = res.error ?? t("ide.git.discardFailed");
        setError(msg);
        useToastStore
          .getState()
          .push({ kind: "error", title: t("ide.git.discardFailed"), body: msg });
      }
    } catch (err) {
      const msg = (err as Error).message || t("ide.git.discardFailed");
      setError(msg);
      useToastStore.getState().push({ kind: "error", title: t("ide.git.discardFailed"), body: msg });
    } finally {
      setBusy(null);
      setDiscardDialogOpen(false);
    }
  };

  if (!selected) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2.5 p-6 text-center select-none">
        <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-surface-muted text-content-subtle">
          <IconGitBranch size={24} />
        </div>
        <p className="text-xs font-medium text-content-muted">{t("ide.git.noDiffSelected")}</p>
        <p className="max-w-[320px] text-[11px] leading-relaxed text-content-subtle">
          {t("ide.git.noDiffSelectedHint")}
        </p>
      </div>
    );
  }

  const isHistory = selected.source === "history";
  const absPath = joinPath(selected.repoPath, selected.filePath);
  const filename = basename(selected.filePath);
  const paneKey = isHistory
    ? `hist:${selected.repoPath}:${selected.commitHash}:${selected.filePath}`
    : `work:${selected.repoPath}:${selected.staged ? "s" : "u"}:${selected.filePath}`;
  const hasStats =
    (selected.additions != null && selected.additions > 0) ||
    (selected.deletions != null && selected.deletions > 0);
  const hasHunks = (hunkStats?.count ?? 0) > 0;

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-surface">
      {/* ── Stage Header ── */}
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-edge bg-surface-muted/40 px-3">
        {/* Left: repo badge + path + status pill + +/- tally */}
        <div className="flex min-w-0 items-center gap-1.5 overflow-hidden">
          <span
            className="max-w-[120px] shrink-0 truncate rounded bg-accent/15 px-1.5 py-0.5 text-[10px] font-medium text-accent"
            title={selected.repoPath}
          >
            {selected.repoName}
          </span>
          <MiddleEllipsis
            text={selected.filePath}
            title={selected.filePath}
            className="flex-initial font-mono text-[11px] font-medium text-content"
          />
          {isHistory ? (
            <span className="flex shrink-0 items-center gap-0.5 rounded border border-accent/30 bg-accent/10 px-1.5 py-0.5 font-mono text-[9px] font-medium text-accent">
              <IconGitCommit size={10} />
              {t("ide.git.historyCommitBadge", { hash: selected.shortHash })}
            </span>
          ) : selected.staged ? (
            <span className="shrink-0 rounded border border-success/30 bg-success/15 px-1 py-0.2 text-[9px] font-medium text-success">
              {t("ide.git.staged")}
            </span>
          ) : (
            <span className="shrink-0 rounded border border-warning/30 bg-warning/15 px-1 py-0.2 text-[9px] font-medium text-warning">
              {t("ide.git.changes")}
            </span>
          )}
          {hasStats && (
            <span className="ml-1 flex shrink-0 items-center gap-0.5 font-mono text-[10px] tabular-nums">
              {selected.additions != null && selected.additions > 0 && (
                <span className="font-medium text-success">+{selected.additions}</span>
              )}
              {selected.deletions != null && selected.deletions > 0 && (
                <span className="font-medium text-danger">−{selected.deletions}</span>
              )}
            </span>
          )}
        </div>

        {/* Right: hunk navigation + view toggles + file actions */}
        <div className="flex shrink-0 items-center gap-1">
          {/* Hunk prev/next navigation */}
          {hasHunks && (
            <div className="flex items-center gap-0.5 rounded border border-edge bg-surface px-1 py-0.5">
              <button
                type="button"
                onClick={() => navRef.current?.prev()}
                title={t("ide.editor.diffPrev")}
                className="flex h-4 w-4 items-center justify-center rounded text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
              >
                <IconChevronUp size={11} />
              </button>
              <span className="px-0.5 font-mono text-[10px] tabular-nums text-content-subtle">
                {(hunkStats?.index ?? 0) + 1}/{hunkStats?.count ?? 0}
              </span>
              <button
                type="button"
                onClick={() => navRef.current?.next()}
                title={t("ide.editor.diffNext")}
                className="flex h-4 w-4 items-center justify-center rounded text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
              >
                <IconChevronDown size={11} />
              </button>
            </div>
          )}

          {/* Split / Unified toggle */}
          <div className="flex items-center rounded border border-edge bg-surface p-0.5">
            <button
              type="button"
              onClick={() => toggleSplitMode(true)}
              className={cn(
                "flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] transition-colors",
                splitMode
                  ? "bg-accent font-medium text-surface"
                  : "text-content-muted hover:text-content",
              )}
              title={t("ide.git.splitView")}
            >
              <IconArrowsSplit size={11} />
              <span className="hidden xl:inline">{t("ide.git.splitView")}</span>
            </button>
            <button
              type="button"
              onClick={() => toggleSplitMode(false)}
              className={cn(
                "flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] transition-colors",
                !splitMode
                  ? "bg-accent font-medium text-surface"
                  : "text-content-muted hover:text-content",
              )}
              title={t("ide.git.unifiedView")}
            >
              <IconSquare size={11} />
              <span className="hidden xl:inline">{t("ide.git.unifiedView")}</span>
            </button>
          </div>

          {/* Hide unchanged regions toggle */}
          <button
            type="button"
            onClick={toggleHideUnchanged}
            className={cn(
              "flex h-6 w-6 items-center justify-center rounded border transition-colors",
              hideUnchanged
                ? "border-accent/40 bg-accent/15 text-accent"
                : "border-edge bg-surface text-content-muted hover:text-content",
            )}
            title={hideUnchanged ? t("ide.git.showUnchanged") : t("ide.git.hideUnchanged")}
          >
            {hideUnchanged ? <IconArrowsMaximize size={12} /> : <IconArrowsMinimize size={12} />}
          </button>

          {/* Line numbers toggle */}
          <button
            type="button"
            onClick={() => setDiffShowLineNumbers(!diffShowLineNumbers)}
            className={cn(
              "flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] transition-colors",
              diffShowLineNumbers
                ? "border-accent/40 bg-accent/15 font-medium text-accent"
                : "border-edge bg-surface text-content-muted hover:text-content",
            )}
            title={diffShowLineNumbers ? t("ide.git.hideLineNumbers") : t("ide.git.showLineNumbers")}
          >
            <span>{t("ide.git.lineNumbers")}</span>
          </button>

          {/* Open source file in main editor (skip for deleted files) */}
          {selected.status !== "deleted" && (
            <button
              type="button"
              onClick={() => openFileInBotRightPanel(absPath)}
              title={t("ide.git.openSourceFile")}
              className="flex h-6 w-6 items-center justify-center rounded border border-edge bg-surface text-content-muted transition-colors hover:border-accent hover:text-accent"
            >
              <IconFileCode size={12} />
            </button>
          )}

          {!isHistory && (
            <>
              <div className="mx-0.5 h-3.5 w-px bg-edge" />
              {selected.staged ? (
                <button
                  type="button"
                  onClick={handleUnstage}
                  disabled={busy !== null}
                  title={t("ide.git.unstageFile")}
                  className="flex items-center gap-1 rounded border border-edge bg-surface px-2 py-0.5 text-[11px] text-content-muted transition-colors hover:border-accent hover:text-accent disabled:opacity-50"
                >
                  {busy === "unstage" ? (
                    <IconLoader2 size={11} className="animate-spin" />
                  ) : (
                    <IconMinus size={11} />
                  )}
                  <span>{t("ide.git.unstage")}</span>
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={handleStage}
                    disabled={busy !== null}
                    title={t("ide.git.stageFile")}
                    className="flex items-center gap-1 rounded border border-edge bg-surface px-2 py-0.5 text-[11px] text-content-muted transition-colors hover:border-accent hover:text-accent disabled:opacity-50"
                  >
                    {busy === "stage" ? (
                      <IconLoader2 size={11} className="animate-spin" />
                    ) : (
                      <IconPlus size={11} />
                    )}
                    <span>{t("ide.git.stage")}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setDiscardDialogOpen(true)}
                    disabled={busy !== null}
                    title={t("ide.git.discard")}
                    className="flex items-center gap-1 rounded border border-edge bg-surface p-1 text-[11px] text-content-subtle transition-colors hover:border-danger/40 hover:bg-danger/10 hover:text-danger disabled:opacity-50"
                  >
                    <IconTrash size={11} />
                  </button>
                </>
              )}
            </>
          )}

          {/* Close diff preview */}
          <button
            type="button"
            onClick={() => setSelected(null)}
            title={t("ide.git.closeDiff")}
            className="flex h-6 w-6 items-center justify-center rounded text-content-subtle transition-colors hover:bg-surface-hover hover:text-content"
          >
            <IconX size={13} />
          </button>
        </div>
      </div>

      {/* Inline error banner */}
      {error && (
        <div className="flex items-start gap-1.5 border-b border-danger/30 bg-danger/10 px-3 py-1.5 text-[11px] text-danger">
          <IconAlertTriangle size={12} className="mt-0.5 shrink-0" />
          <span className="min-w-0 flex-1 break-words">{error}</span>
          <button
            type="button"
            onClick={() => setError(null)}
            className="shrink-0 rounded p-0.5 hover:bg-danger/10"
          >
            <IconX size={11} />
          </button>
        </div>
      )}

      {/* ── Diff Body (reuses DiffPane for safe Monaco model disposal + LSP) ── */}
      <div className="relative min-h-0 flex-1 overflow-hidden">
        {loading ? (
          <div className="flex h-full items-center justify-center gap-2 text-xs text-content-subtle">
            <IconLoader2 size={14} className="animate-spin" />
            <span>{t("ide.editor.loadingDiff")}</span>
          </div>
        ) : (
          <DiffPane
            key={paneKey}
            filePath={absPath}
            before={before}
            after={after}
            navRef={navRef}
            onStats={setHunkStats}
            renderSideBySide={splitMode}
            hideUnchangedRegions={hideUnchanged}
          />
        )}
      </div>

      {/* ── Discard Confirmation Dialog ── */}
      <Dialog.Root open={discardDialogOpen} onOpenChange={setDiscardDialogOpen}>
        <Dialog.Portal>
          <Dialog.Backdrop />
          <Dialog.Popup className="w-[360px] max-w-[90vw] p-4">
            <div className="flex items-start gap-3 pr-6">
              <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-danger/10 text-danger">
                <IconAlertTriangle size={16} />
              </span>
              <div className="min-w-0 flex-1">
                <Dialog.Title>{t("ide.git.discardQ")}</Dialog.Title>
                <Dialog.Description className="mt-1 text-xs text-content-subtle">
                  {t("ide.git.discardDesc", { n: 1 })} ({filename})
                </Dialog.Description>
              </div>
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <Button variant="ghost" size="sm" onClick={() => setDiscardDialogOpen(false)}>
                {t("common.cancel")}
              </Button>
              <Button
                variant="danger"
                size="sm"
                onClick={handleDiscardConfirm}
                disabled={busy !== null}
              >
                {busy === "discard" ? (
                  <IconLoader2 size={12} className="animate-spin" />
                ) : (
                  <IconTrash size={12} />
                )}
                {t("ide.git.discard")}
              </Button>
            </div>
            <Dialog.Close />
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}
