import { useCallback, useMemo, useState, type ReactNode } from "react";
import { Menu } from "@base-ui/react/menu";
import { api } from "@renderer/lib/api.js";
import { cn } from "@renderer/lib/cn.js";
import { Button, Dialog } from "@renderer/components/ui/index.js";
import type {
  GitBranchInfo,
  GitBranchListResult,
  GitMergePreviewResult,
} from "@contracts/ipc";
import {
  IconAlertTriangle,
  IconCheck,
  IconChevronDown,
  IconGitBranch,
  IconGitCommit,
  IconGitMerge,
  IconLoader2,
  IconPlus,
  IconTag,
  IconTrash,
} from "@renderer/lib/icons.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import type { GitOpLogEntry } from "./types.js";

export function BranchPicker({
  repoPath,
  currentBranch,
  isDirty,
  onError,
  onLog,
  onBusyMergeChange,
  onMergeConflict,
}: {
  repoPath: string;
  currentBranch: string;
  isDirty: boolean;
  onError: (msg: string | null) => void;
  onLog: (entry: Omit<GitOpLogEntry, "id" | "timestamp">) => void;
  onBusyMergeChange: (merging: boolean) => void;
  onMergeConflict: (branch: string, files: string[]) => void;
}) {
  const { t } = useI18n();
  const [branchMenuOpen, setBranchMenuOpen] = useState(false);
  const [branches, setBranches] = useState<GitBranchListResult | null>(null);
  const [branchesLoading, setBranchesLoading] = useState(false);
  const [branchQuery, setBranchQuery] = useState("");
  const [checkingOut, setCheckingOut] = useState(false);
  const [newBranchOpen, setNewBranchOpen] = useState(false);
  const [newBranchName, setNewBranchName] = useState("");

  // Branch delete confirm state
  const [pendingDelete, setPendingDelete] = useState<GitBranchInfo | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleteNeedsForce, setDeleteNeedsForce] = useState(false);

  // Branch merge confirm state
  const [mergeTarget, setMergeTarget] = useState<GitBranchInfo | null>(null);
  const [mergePreviewLoading, setMergePreviewLoading] = useState(false);
  const [mergePreviewData, setMergePreviewData] = useState<GitMergePreviewResult | null>(null);
  const [merging, setMerging] = useState(false);

  const loadBranches = useCallback(async () => {
    setBranchesLoading(true);
    setBranchQuery("");
    try {
      const { branches: list } = await api.git.listBranches({ repoPath });
      setBranches(list);
    } catch {
      setBranches(null);
    } finally {
      setBranchesLoading(false);
    }
  }, [repoPath]);

  const handleCheckout = useCallback(
    async (branch: string, newBranch?: string) => {
      setCheckingOut(true);
      onError(null);
      try {
        const res = await api.git.checkout({ repoPath, branch, newBranch });
        if (!res.ok) {
          onError(res.error ?? t("ide.git.checkoutFailed"));
          onLog({ op: "checkout", status: "failure", message: res.error });
        } else {
          onLog({ op: "checkout", status: "success" });
        }
      } catch (err) {
        const msg = (err as Error).message ?? t("ide.git.checkoutFailed");
        onError(msg);
        onLog({ op: "checkout", status: "failure", message: msg });
      } finally {
        setCheckingOut(false);
      }
    },
    [repoPath, onError, onLog, t],
  );

  const handleCreateBranch = useCallback(async () => {
    const name = newBranchName.trim();
    if (!name) return;
    setNewBranchOpen(false);
    setNewBranchName("");
    await handleCheckout("HEAD", name);
  }, [newBranchName, handleCheckout]);

  const openMergeDialog = useCallback(
    (b: GitBranchInfo) => {
      setBranchMenuOpen(false);
      setMergeTarget(b);
      setMergePreviewLoading(true);
      setMergePreviewData(null);
      api.git
        .mergePreview({ repoPath, source: b.name })
        .then((data) => setMergePreviewData(data))
        .catch(() => setMergePreviewData(null))
        .finally(() => setMergePreviewLoading(false));
    },
    [repoPath],
  );

  const openDeleteDialog = useCallback((b: GitBranchInfo) => {
    setBranchMenuOpen(false);
    setPendingDelete(b);
    setDeleteError(null);
    setDeleteNeedsForce(false);
  }, []);

  const handleDeleteBranch = async (force: boolean) => {
    if (!pendingDelete || deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      const res = await api.git.deleteBranch({
        repoPath,
        branch: pendingDelete.name,
        force,
      });
      if (!res.ok) {
        const msg = res.error ?? t("ide.git.deleteBranchFailed");
        setDeleteError(msg);
        if (/not fully merged|未完全合并/i.test(msg)) setDeleteNeedsForce(true);
        return;
      }
      onLog({ op: "deleteBranch", status: "success" });
      setPendingDelete(null);
    } catch (err) {
      const msg = (err as Error).message ?? t("ide.git.deleteBranchFailed");
      setDeleteError(msg);
      onLog({ op: "deleteBranch", status: "failure", message: msg });
    } finally {
      setDeleting(false);
    }
  };

  const handleMerge = async () => {
    if (!mergeTarget || merging) return;
    setMerging(true);
    onBusyMergeChange(true);
    onError(null);
    try {
      const res = await api.git.merge({ repoPath, source: mergeTarget.name });
      if (!res.ok) {
        onError(res.error ?? t("ide.git.mergeFailed"));
        onLog({ op: "merge", status: "failure", message: res.error });
      } else if (res.conflict && res.conflictedFiles && res.conflictedFiles.length > 0) {
        onMergeConflict(mergeTarget.name, res.conflictedFiles);
      } else {
        onLog({ op: "merge", status: "success" });
      }
      setMergeTarget(null);
    } catch (err) {
      const msg = (err as Error).message ?? t("ide.git.mergeFailed");
      onError(msg);
      onLog({ op: "merge", status: "failure", message: msg });
    } finally {
      setMerging(false);
      onBusyMergeChange(false);
    }
  };

  // Full set of local branch names (NEVER filtered by search query) so remote
  // branch checkout checks whether a local counterpart actually exists.
  const allLocalNames = useMemo(
    () => new Set(branches?.local.map((b) => b.name) ?? []),
    [branches],
  );

  const filteredBranches = useMemo(() => {
    if (!branches) return null;
    const q = branchQuery.trim().toLowerCase();
    if (!q) return branches;
    const match = (b: GitBranchInfo) =>
      b.name.toLowerCase().includes(q) || b.label.toLowerCase().includes(q);
    return {
      current: branches.current,
      detached: branches.detached,
      local: branches.local.filter(match),
      remote: branches.remote.filter(match),
      tags: branches.tags.filter(match),
    };
  }, [branches, branchQuery]);

  return (
    <>
      <Menu.Root
        open={branchMenuOpen}
        onOpenChange={(open) => {
          setBranchMenuOpen(open);
          if (open) void loadBranches();
        }}
      >
        <Menu.Trigger
          className={cn(
            "flex shrink-0 items-center gap-0.5 rounded bg-surface-muted px-1.5 py-0.5 font-mono [font-size:var(--rp-fs-xxs)] text-content-muted transition-colors",
            "hover:bg-surface-hover hover:text-content",
          )}
          title={t("ide.git.switchBranch")}
        >
          <IconGitBranch size={10} className="shrink-0 opacity-80" />
          <span className="max-w-[120px] truncate">{currentBranch || "HEAD"}</span>
          <IconChevronDown size={9} className="shrink-0 opacity-60" />
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Positioner side="bottom" align="start" sideOffset={4}>
            <Menu.Popup
              className={cn(
                "z-50 flex max-h-[360px] w-[300px] min-w-[260px] max-w-[320px] flex-col rounded-md border border-edge bg-surface py-1 shadow-2xl",
                "data-[ending-style]:scale-95 data-[ending-style]:opacity-0",
                "data-[starting-style]:scale-95 data-[starting-style]:opacity-0",
                "transition-[transform,opacity] duration-100",
              )}
            >
              <div className="flex items-center gap-1 px-2 pb-1">
                <input
                  value={branchQuery}
                  onChange={(e) => setBranchQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (["ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)) {
                      e.stopPropagation();
                    }
                  }}
                  placeholder={t("ide.git.searchBranches")}
                  className="min-w-0 flex-1 rounded border border-edge bg-surface px-1.5 py-0.5 text-[11px] text-content outline-none placeholder:text-content-subtle focus:border-accent"
                />
                <button
                  type="button"
                  onClick={() => {
                    setBranchMenuOpen(false);
                    setNewBranchOpen(true);
                  }}
                  title={t("ide.git.newBranch")}
                  className="flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 text-[11px] text-content-muted transition-colors hover:bg-surface-muted hover:text-accent"
                >
                  <IconPlus size={11} />
                </button>
              </div>

              <div className="min-h-0 flex-1 overflow-y-auto">
                {branchesLoading ? (
                  <div className="flex items-center justify-center gap-1.5 px-3 py-4 text-[11px] text-content-subtle">
                    <IconLoader2 size={12} className="animate-spin" />
                    {t("common.loading")}
                  </div>
                ) : !filteredBranches ? (
                  <div className="px-3 py-4 text-center text-[11px] text-content-subtle">
                    {t("ide.git.cannotReadBranches")}
                  </div>
                ) : (
                  <>
                    {checkingOut && (
                      <div className="flex items-center justify-center gap-1.5 border-b border-edge px-3 py-1 text-[11px] text-content-subtle">
                        <IconLoader2 size={12} className="animate-spin" />
                        {t("ide.git.switching")}
                      </div>
                    )}
                    {filteredBranches.local.length === 0 &&
                      filteredBranches.remote.length === 0 &&
                      filteredBranches.tags.length === 0 && (
                        <div className="px-3 py-3 text-center text-[11px] text-content-subtle">
                          {branchQuery ? t("ide.git.noMatch") : t("ide.git.noBranches")}
                        </div>
                      )}
                    {filteredBranches.local.length > 0 && (
                      <BranchGroup
                        label={t("ide.git.localBranches")}
                        items={filteredBranches.local}
                        localNames={allLocalNames}
                        onCheckout={handleCheckout}
                        onMerge={openMergeDialog}
                        onDelete={openDeleteDialog}
                      />
                    )}
                    {filteredBranches.remote.length > 0 && (
                      <BranchGroup
                        label={t("ide.git.remoteBranches")}
                        items={filteredBranches.remote}
                        localNames={allLocalNames}
                        onCheckout={handleCheckout}
                        onMerge={openMergeDialog}
                      />
                    )}
                    {filteredBranches.tags.length > 0 && (
                      <BranchGroup
                        label={t("ide.git.tags")}
                        items={filteredBranches.tags}
                        localNames={allLocalNames}
                        onCheckout={handleCheckout}
                        icon={<IconTag size={11} />}
                      />
                    )}
                  </>
                )}
              </div>
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>

      {/* Delete branch confirm dialog */}
      <Dialog.Root
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open && !deleting) setPendingDelete(null);
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop />
          <Dialog.Popup className="w-[360px] max-w-[90vw] p-4">
            <div className="flex items-start gap-3 pr-6">
              <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-danger/10 text-danger">
                <IconAlertTriangle size={16} />
              </span>
              <div className="min-w-0 flex-1">
                <Dialog.Title>{t("ide.git.deleteBranchQ")}</Dialog.Title>
                <Dialog.Description className="mt-1 break-all">
                  {t("ide.git.deleteBranchDesc", { branch: pendingDelete?.name ?? "" })}
                </Dialog.Description>
              </div>
            </div>
            {deleteError && (
              <div className="mt-3 max-h-24 overflow-y-auto whitespace-pre-wrap break-all rounded bg-danger/10 px-2.5 py-1.5 text-[11px] text-danger">
                {deleteError}
              </div>
            )}
            {deleteError && deleteNeedsForce && (
              <div className="mt-2 text-[11px] text-content-muted">
                {t("ide.git.deleteBranchUnmerged")}
              </div>
            )}
            <div className="mt-4 flex justify-end gap-2">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setPendingDelete(null)}
                disabled={deleting}
              >
                {t("common.cancel")}
              </Button>
              <Button
                variant="danger"
                size="sm"
                onClick={() => void handleDeleteBranch(deleteNeedsForce)}
                disabled={deleting}
              >
                {deleting ? <IconLoader2 size={12} className="animate-spin" /> : <IconTrash size={12} />}
                {deleteNeedsForce ? t("ide.git.deleteBranchForce") : t("common.delete")}
              </Button>
            </div>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>

      {/* New branch dialog */}
      <Dialog.Root open={newBranchOpen} onOpenChange={setNewBranchOpen}>
        <Dialog.Portal>
          <Dialog.Backdrop />
          <Dialog.Popup className="w-[360px] max-w-[90vw] p-4">
            <Dialog.Title>{t("ide.git.newBranch")}</Dialog.Title>
            <Dialog.Description className="mt-1">{t("ide.git.newBranchDesc")}</Dialog.Description>
            <input
              value={newBranchName}
              onChange={(e) => setNewBranchName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && newBranchName.trim()) void handleCreateBranch();
              }}
              autoFocus
              placeholder={t("ide.git.branchNamePlaceholder")}
              className="mt-3 w-full rounded-md border border-edge-input bg-surface px-2.5 py-1.5 text-xs text-content outline-none placeholder:text-content-subtle focus:border-accent"
            />
            <div className="mt-3 flex justify-end gap-2">
              <Button variant="ghost" size="sm" onClick={() => setNewBranchOpen(false)}>
                {t("common.cancel")}
              </Button>
              <Button size="sm" onClick={handleCreateBranch} disabled={!newBranchName.trim() || checkingOut}>
                {checkingOut ? <IconLoader2 size={12} className="animate-spin" /> : <IconPlus size={12} />}
                {t("ide.git.createAndSwitch")}
              </Button>
            </div>
            <Dialog.Close />
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Merge confirm dialog */}
      <Dialog.Root
        open={mergeTarget !== null}
        onOpenChange={(open) => {
          if (!open && !merging) setMergeTarget(null);
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop />
          <Dialog.Popup className="w-[400px] max-w-[90vw] p-4">
            <div className="flex items-start gap-3 pr-6">
              <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-accent/10 text-accent">
                <IconGitMerge size={16} />
              </span>
              <div className="min-w-0 flex-1">
                <Dialog.Title>{t("ide.git.mergeBranch")}</Dialog.Title>
                <Dialog.Description className="mt-1">
                  {t("ide.git.mergeDesc", {
                    source: mergeTarget?.name ?? "",
                    target: currentBranch || "HEAD",
                  })}
                </Dialog.Description>
                <div className="mt-2 space-y-1 text-[11px]">
                  {mergePreviewLoading ? (
                    <div className="flex items-center gap-1.5 text-content-subtle">
                      <IconLoader2 size={12} className="animate-spin" />
                      {t("common.loading")}
                    </div>
                  ) : mergePreviewData?.ok ? (
                    mergePreviewData.upToDate ? (
                      <div className="flex items-center gap-1.5 text-content-subtle">
                        <IconCheck size={12} className="shrink-0 text-accent" />
                        {t("ide.git.mergeUpToDate")}
                      </div>
                    ) : (
                      <>
                        <div className="flex items-center gap-1.5 text-content-muted">
                          <IconGitCommit size={12} className="shrink-0 text-content-subtle" />
                          {t("ide.git.mergeIncoming", { n: mergePreviewData.incomingCommits })}
                        </div>
                        {mergePreviewData.fastForward && (
                          <div className="flex items-center gap-1.5 text-content-muted">
                            <IconChevronDown size={12} className="shrink-0 text-info" />
                            {t("ide.git.mergeFastForward")}
                          </div>
                        )}
                      </>
                    )
                  ) : (
                    <div className="flex items-start gap-1.5 text-danger">
                      <IconAlertTriangle size={12} className="mt-0.5 shrink-0" />
                      <span className="break-words">
                        {mergePreviewData?.error ?? t("ide.git.mergePreviewFailed")}
                      </span>
                    </div>
                  )}
                  {isDirty && (
                    <div className="flex items-start gap-1.5 text-warning">
                      <IconAlertTriangle size={12} className="mt-0.5 shrink-0" />
                      {t("ide.git.mergeDirty")}
                    </div>
                  )}
                </div>
              </div>
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <Button variant="ghost" size="sm" onClick={() => setMergeTarget(null)} disabled={merging}>
                {t("common.cancel")}
              </Button>
              <Button
                size="sm"
                onClick={handleMerge}
                disabled={merging || mergePreviewLoading || !mergePreviewData?.ok || mergePreviewData.upToDate}
              >
                {merging ? <IconLoader2 size={12} className="animate-spin" /> : <IconGitMerge size={12} />}
                {t("ide.git.merge")}
              </Button>
            </div>
            <Dialog.Close />
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}

function BranchGroup({
  label,
  items,
  localNames,
  onCheckout,
  onMerge,
  onDelete,
  icon,
}: {
  label: string;
  items: GitBranchInfo[];
  localNames: Set<string>;
  onCheckout: (branch: string, newBranch?: string) => void;
  onMerge?: (b: GitBranchInfo) => void;
  onDelete?: (b: GitBranchInfo) => void;
  icon?: ReactNode;
}) {
  const { t } = useI18n();
  const handleClick = (b: GitBranchInfo) => {
    if (b.current) return;
    if (b.type === "remote") {
      const shortName = b.name.includes("/") ? b.name.slice(b.name.indexOf("/") + 1) : b.name;
      if (localNames.has(shortName)) {
        onCheckout(shortName);
      } else {
        onCheckout(b.name, shortName);
      }
    } else {
      onCheckout(b.name);
    }
  };
  return (
    <div className="py-0.5">
      <div className="px-2 py-0.5 text-[10px] uppercase tracking-wide text-content-subtle">
        {label}
      </div>
      {items.map((b) => (
        <Menu.Item
          key={`${b.type}/${b.name}`}
          onClick={() => handleClick(b)}
          className={cn(
            "group flex w-full items-center gap-1.5 px-2 py-1 text-left text-[11px] outline-none select-none",
            "data-[highlighted]:bg-surface-muted",
            b.current ? "text-accent" : "text-content-muted",
          )}
        >
          <span className="shrink-0 opacity-80">{icon ?? <IconGitBranch size={11} />}</span>
          <span className="min-w-0 flex-1 truncate font-mono">{b.name}</span>
          {b.label && (
            <span
              className="min-w-0 max-w-[120px] truncate text-[10px] text-content-subtle group-hover:opacity-0"
              title={b.label}
            >
              {b.label}
            </span>
          )}
          {!b.current && b.type !== "tag" && onMerge && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onMerge(b);
              }}
              title={t("ide.git.mergeIntoBranch")}
              className={cn(
                "flex h-5 w-5 shrink-0 items-center justify-center rounded text-content-subtle transition-opacity",
                "opacity-0 hover:bg-surface-hover hover:text-accent group-hover:opacity-100",
              )}
            >
              <IconGitMerge size={11} />
            </button>
          )}
          {!b.current && b.type === "local" && onDelete && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onDelete(b);
              }}
              title={t("ide.git.deleteBranch")}
              className={cn(
                "flex h-5 w-5 shrink-0 items-center justify-center rounded text-content-subtle transition-opacity",
                "opacity-0 hover:bg-surface-hover hover:text-danger group-hover:opacity-100",
              )}
            >
              <IconTrash size={11} />
            </button>
          )}
          {b.current && <IconCheck size={11} className="shrink-0" />}
        </Menu.Item>
      ))}
    </div>
  );
}
