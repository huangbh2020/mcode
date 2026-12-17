/**
 * ForkSessionDialog — modal to branch off an independent exploratory session
 * with cloned or carried-over model context, optional target provider switching
 * (e.g. Claude → Antigravity), and Git Worktree workspace options.
 */
import { useState, useEffect, useMemo } from "react";
import { Dialog } from "@renderer/components/ui/dialog.js";
import { Button } from "@renderer/components/ui/button.js";
import { IconGitFork, IconInfoCircle, IconLoader2 } from "@renderer/lib/icons.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { useToastStore } from "@renderer/stores/toastStore.js";
import { ProviderDropdown } from "./ProviderDropdown.js";

export interface ForkSessionDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sessionId: string;
  messageId?: string;
  initialTitle?: string;
  /** Source session's provider id (used to initialize target provider & detect cross-provider fork). */
  sourceProviderId?: string;
  /** Source session's materialized worktree path, if any. */
  sourceWorktreePath?: string | null;
}

type WorktreeChoice = "local" | "inherit" | "new";

export function ForkSessionDialog({
  open,
  onOpenChange,
  sessionId,
  messageId,
  initialTitle,
  sourceProviderId,
  sourceWorktreePath,
}: ForkSessionDialogProps) {
  const { t } = useI18n();
  const providers = useSessionStore((s) => s.providers);
  const storeProviderId = useSessionStore((s) => s.providerId);
  const effectiveSourceProviderId = sourceProviderId ?? storeProviderId;

  const [title, setTitle] = useState("");
  const [titleTouched, setTitleTouched] = useState(false);
  const [targetProviderId, setTargetProviderId] = useState(effectiveSourceProviderId);
  const [worktreeChoice, setWorktreeChoice] = useState<WorktreeChoice>("local");
  const [loading, setLoading] = useState(false);

  const hasSourceWorktree = Boolean(sourceWorktreePath);
  const isCrossProvider = targetProviderId !== effectiveSourceProviderId;

  const targetProviderName = useMemo(
    () => providers.find((p) => p.id === targetProviderId)?.displayName ?? targetProviderId,
    [providers, targetProviderId],
  );

  useEffect(() => {
    if (open) {
      setTargetProviderId(effectiveSourceProviderId);
      setTitle(initialTitle ? `${initialTitle} (${t("chatStream.fork.button")})` : "");
      setTitleTouched(false);
      setWorktreeChoice(hasSourceWorktree ? "inherit" : "local");
      setLoading(false);
    }
  }, [open, initialTitle, effectiveSourceProviderId, hasSourceWorktree, t]);

  // Update the default title suffix when switching target provider unless the user manually edited the title.
  const handleProviderChange = (nextProviderId: string) => {
    setTargetProviderId(nextProviderId);
    if (!titleTouched && initialTitle) {
      const nextCross = nextProviderId !== effectiveSourceProviderId;
      const nextName =
        providers.find((p) => p.id === nextProviderId)?.displayName ?? nextProviderId;
      setTitle(
        nextCross
          ? `${initialTitle} (${nextName})`
          : `${initialTitle} (${t("chatStream.fork.button")})`,
      );
    }
  };

  const handleConfirm = async () => {
    if (loading) return;
    setLoading(true);
    try {
      await useSessionStore.getState().forkSession({
        sessionId,
        messageId,
        title: title.trim() || undefined,
        providerId: targetProviderId,
        useWorktree: worktreeChoice === "new",
        inheritWorktree: worktreeChoice === "inherit",
      });
      useToastStore.getState().push({
        kind: "info",
        title: isCrossProvider
          ? t("chatStream.fork.crossProviderSuccessToast", { provider: targetProviderName })
          : t("chatStream.fork.successToast"),
      });
      onOpenChange(false);
    } catch (err) {
      useToastStore.getState().push({
        kind: "error",
        title: t("chatStream.fork.failed"),
        body: (err as Error).message,
      });
    } finally {
      setLoading(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop />
        <Dialog.Popup className="w-full max-w-md p-5">
          <div className="flex items-center gap-2 mb-3 text-content">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-accent/10 text-accent">
              <IconGitFork size={18} />
            </div>
            <div>
              <Dialog.Title className="text-sm font-semibold">
                {t("chatStream.fork.dialogTitle")}
              </Dialog.Title>
              <Dialog.Description className="text-xs text-content-subtle mt-0.5">
                {t("chatStream.fork.dialogDesc")}
              </Dialog.Description>
            </div>
          </div>

          <div className="space-y-4 my-4">
            {providers.length > 1 && (
              <div>
                <label className="block text-xs font-medium text-content mb-1.5">
                  {t("chatStream.fork.providerLabel")}
                </label>
                <div className="flex items-center justify-between gap-2 rounded-lg border border-edge bg-surface-muted/40 px-2.5 py-1.5">
                  <ProviderDropdown
                    controller={{
                      providerId: targetProviderId,
                      onChange: handleProviderChange,
                      disabled: loading,
                    }}
                  />
                  <span className="text-[11px] text-content-subtle truncate">
                    {isCrossProvider
                      ? t("chatStream.fork.providerCrossBadge")
                      : t("chatStream.fork.providerSameBadge")}
                  </span>
                </div>
                {isCrossProvider && (
                  <div className="mt-2 flex items-start gap-1.5 rounded-md border border-accent/25 bg-accent/5 px-2.5 py-2 text-[11px] leading-relaxed text-content-muted">
                    <IconInfoCircle size={14} className="mt-0.5 shrink-0 text-accent" />
                    <span>
                      {t("chatStream.fork.crossProviderHint", { provider: targetProviderName })}
                    </span>
                  </div>
                )}
              </div>
            )}

            <div>
              <label className="block text-xs font-medium text-content mb-1.5">
                {t("chatStream.fork.titleLabel")}
              </label>
              <input
                type="text"
                value={title}
                onChange={(e) => {
                  setTitleTouched(true);
                  setTitle(e.target.value);
                }}
                placeholder={t("chatStream.fork.titlePlaceholder")}
                className="w-full rounded-md border border-edge bg-surface-muted/50 px-3 py-1.5 text-xs text-content placeholder:text-content-subtle focus:border-accent focus:outline-none"
              />
            </div>

            {hasSourceWorktree ? (
              <div className="space-y-1.5">
                <div className="text-xs font-medium text-content">
                  {t("chatStream.fork.workspaceLabel")}
                </div>
                <div className="space-y-1.5">
                  <label className="flex items-start gap-2.5 cursor-pointer rounded-lg border border-edge/60 bg-surface-muted/30 p-2 transition-colors hover:bg-surface-hover/50">
                    <input
                      type="radio"
                      name="fork-workspace"
                      checked={worktreeChoice === "inherit"}
                      onChange={() => setWorktreeChoice("inherit")}
                      className="mt-0.5 text-accent focus:ring-accent"
                    />
                    <div className="flex-1 text-xs">
                      <div className="font-medium text-content">
                        {t("chatStream.fork.workspaceInheritLabel")}
                      </div>
                      <div className="text-[11px] text-content-subtle mt-0.5">
                        {t("chatStream.fork.workspaceInheritHint")}
                      </div>
                    </div>
                  </label>
                  <label className="flex items-start gap-2.5 cursor-pointer rounded-lg border border-edge/60 bg-surface-muted/30 p-2 transition-colors hover:bg-surface-hover/50">
                    <input
                      type="radio"
                      name="fork-workspace"
                      checked={worktreeChoice === "new"}
                      onChange={() => setWorktreeChoice("new")}
                      className="mt-0.5 text-accent focus:ring-accent"
                    />
                    <div className="flex-1 text-xs">
                      <div className="font-medium text-content">
                        {t("chatStream.fork.useWorktreeLabel")}
                      </div>
                      <div className="text-[11px] text-content-subtle mt-0.5">
                        {t("chatStream.fork.useWorktreeHint")}
                      </div>
                    </div>
                  </label>
                  <label className="flex items-start gap-2.5 cursor-pointer rounded-lg border border-edge/60 bg-surface-muted/30 p-2 transition-colors hover:bg-surface-hover/50">
                    <input
                      type="radio"
                      name="fork-workspace"
                      checked={worktreeChoice === "local"}
                      onChange={() => setWorktreeChoice("local")}
                      className="mt-0.5 text-accent focus:ring-accent"
                    />
                    <div className="flex-1 text-xs">
                      <div className="font-medium text-content">
                        {t("chatStream.fork.workspaceMainLabel")}
                      </div>
                      <div className="text-[11px] text-content-subtle mt-0.5">
                        {t("chatStream.fork.workspaceMainHint")}
                      </div>
                    </div>
                  </label>
                </div>
              </div>
            ) : (
              <label className="flex items-start gap-2.5 cursor-pointer rounded-lg border border-edge/60 bg-surface-muted/30 p-2.5 transition-colors hover:bg-surface-hover/50">
                <input
                  type="checkbox"
                  checked={worktreeChoice === "new"}
                  onChange={(e) => setWorktreeChoice(e.target.checked ? "new" : "local")}
                  className="mt-0.5 rounded border-edge text-accent focus:ring-accent"
                />
                <div className="flex-1 text-xs">
                  <div className="font-medium text-content">
                    {t("chatStream.fork.useWorktreeLabel")}
                  </div>
                  <div className="text-[11px] text-content-subtle mt-0.5">
                    {t("chatStream.fork.useWorktreeHint")}
                  </div>
                </div>
              </label>
            )}
          </div>

          <div className="flex items-center justify-end gap-2 pt-2 border-t border-edge/60">
            <Button
              variant="ghost"
              size="sm"
              disabled={loading}
              onClick={() => onOpenChange(false)}
            >
              {t("common.cancel")}
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={loading}
              onClick={handleConfirm}
              className="gap-1.5"
            >
              {loading ? (
                <IconLoader2 size={14} className="animate-spin" />
              ) : (
                <IconGitFork size={14} />
              )}
              {t("chatStream.fork.confirm")}
            </Button>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
