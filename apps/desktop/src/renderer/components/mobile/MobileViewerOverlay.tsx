/**
 * MobileViewerOverlay — the mobile shell's fullscreen viewer for chat-stream
 * content the desktop shows in its Electron-only panes:
 *  - file: a read-only file (FileLink taps / mobile files browsing)
 *  - diff: a turn's file change — frozen `before` snapshot vs current disk
 *  - plan: plan markdown (PlanStreamBlock "查看计划" taps)
 */
import { useCallback, useEffect, useState } from "react";
import { api } from "@renderer/lib/api.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { basename } from "@renderer/lib/path.js";
import { Markdown } from "@renderer/components/chat/Markdown.js";
import { DiffView } from "@renderer/components/chat/DiffView.js";
import { lineDiff } from "@renderer/lib/lineDiff.js";
import { FileViewerContent } from "./FileViewer.js";
import { IconChevronLeft, IconEye, IconLoader2 } from "@renderer/lib/icons.js";

export function MobileViewerOverlay() {
  const { t } = useI18n();
  const target = useSessionStore((s) => s.mobileViewer);
  const close = useSessionStore((s) => s.closeMobileViewer);
  const openMobileViewer = useSessionStore((s) => s.openMobileViewer);
  const navigateFile = useCallback(
    (entry: { name: string; path: string }) =>
      openMobileViewer({ kind: "file", name: entry.name, path: entry.path }),
    [openMobileViewer],
  );
  if (!target) return null;

  const title =
    target.kind === "plan"
      ? t("ide.viewer.plan")
      : target.kind === "file"
        ? target.name
        : basename(target.path);

  const isHtmlDiff = target.kind === "diff" && /\.html?$/i.test(target.path);

  return (
    <div className="pt-safe fixed inset-0 z-50 flex flex-col bg-surface">
      {target.kind === "file" ? (
        <FileViewerContent
          name={target.name}
          path={target.path}
          line={target.line}
          endLine={target.endLine}
          onClose={close}
          onNavigate={navigateFile}
        />
      ) : (
        <>
          <div className="flex h-[38px] shrink-0 items-center gap-1 border-b border-edge bg-surface-muted px-1.5">
            <button
              type="button"
              onClick={close}
              aria-label={t("layout.mobile.back")}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-content-muted active:bg-surface-hover"
            >
              <IconChevronLeft size={17} />
            </button>
            <div
              className={
                target.kind === "plan"
                  ? "min-w-0 flex-1 truncate px-1 text-center text-[13px] font-semibold text-content"
                  : "min-w-0 flex-1 truncate px-1 text-center font-mono text-[12px] font-semibold text-content"
              }
            >
              {title}
            </div>
            {isHtmlDiff ? (
              <button
                type="button"
                onClick={() =>
                  openMobileViewer({
                    kind: "file",
                    name: basename(target.path),
                    path: target.path,
                  })
                }
                className="flex h-6 shrink-0 items-center gap-1 rounded-md border border-edge bg-surface px-2 text-[11px] font-medium text-content-muted active:bg-surface-hover"
              >
                <IconEye size={12} />
                {t("ide.viewer.mdPreview")}
              </button>
            ) : (
              <span className="w-7 shrink-0" />
            )}
          </div>
          {target.kind === "diff" && <DiffContent path={target.path} before={target.before} />}
          {target.kind === "plan" && (
            <div className="pb-safe-6 min-h-0 flex-1 overflow-auto px-3 py-2.5">
              <Markdown>{target.plan}</Markdown>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function DiffContent({ path, before }: { path: string; before: string | undefined }) {
  const { t } = useI18n();
  const [after, setAfter] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setAfter(null);
    setFailed(false);
    void api.file
      .readFile({ filePath: path })
      .then((res) => {
        if (!cancelled) setAfter(res.content ?? "");
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [path]);

  if (before === undefined) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="shrink-0 border-b border-edge bg-surface-muted/60 px-3 py-1.5 text-center text-[11px] text-content-subtle">
          {t("ide.viewer.missingSnapshot")}
        </div>
        <FileViewerContent name={basename(path)} path={path} />
      </div>
    );
  }
  if (failed) {
    return (
      <div className="flex flex-1 items-center justify-center text-sm text-content-subtle">
        {t("ide.viewer.readFailed")}
      </div>
    );
  }
  if (after === null) {
    return (
      <div className="flex flex-1 items-center justify-center text-content-subtle">
        <IconLoader2 size={18} className="animate-spin" />
      </div>
    );
  }
  const diff = lineDiff(before, after);
  return (
    <div className="pb-safe-3 min-h-0 flex-1 overflow-auto p-2">
      <DiffView diff={diff} filePath={path} dedent={false} scrollClassName="max-h-none h-full" />
    </div>
  );
}
