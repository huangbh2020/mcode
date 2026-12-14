import { useEffect, useState } from "react";
import Image from "@tiptap/extension-image";
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from "@tiptap/react";
import { api } from "@renderer/lib/api.js";
import { cn } from "@renderer/lib/cn.js";
import { fileHrefToPath, isAbsolutePath, isLocalFileHref } from "@renderer/lib/fileLink.js";
import { resolveRelativePath } from "@renderer/lib/path.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { IconCheck, IconPencil, IconPhotoOff, IconTrash, IconX } from "@renderer/lib/icons.js";
import { ImageWithPreview } from "@renderer/components/ui/image-preview.js";

/** In-memory cache of resolved local image data URLs so typing in the document
 *  never flashes loading spinners for already-decoded local images. */
const localImageCache = new Map<string, string>();

export interface LocalImageOptions {
  baseDir: string | null;
  projectPath: string | null;
}

function LocalImageView({ node, updateAttributes, deleteNode, editor, selected, extension }: NodeViewProps) {
  const { t } = useI18n();
  const src = String(node.attrs.src ?? "");
  const alt = String(node.attrs.alt ?? "");
  const opts = extension.options as LocalImageOptions;
  const baseDir = opts.baseDir;

  const isLocal = Boolean(src) && isLocalFileHref(src);
  const resolvedLocalPath = (() => {
    if (!isLocal) return null;
    const rawPath = fileHrefToPath(src);
    return baseDir && !isAbsolutePath(rawPath)
      ? resolveRelativePath(baseDir, rawPath)
      : rawPath;
  })();

  const [dataUrl, setDataUrl] = useState<string | null>(() => {
    if (!resolvedLocalPath) return null;
    return localImageCache.get(resolvedLocalPath) ?? null;
  });
  const [loadFailed, setLoadFailed] = useState(false);
  const [editingMeta, setEditingMeta] = useState(false);
  const [draftAlt, setDraftAlt] = useState(alt);
  const [draftSrc, setDraftSrc] = useState(src);

  useEffect(() => {
    setDraftAlt(alt);
    setDraftSrc(src);
  }, [alt, src]);

  useEffect(() => {
    if (!resolvedLocalPath) {
      setDataUrl(null);
      setLoadFailed(false);
      return;
    }
    const cached = localImageCache.get(resolvedLocalPath);
    if (cached) {
      setDataUrl(cached);
      setLoadFailed(false);
      return;
    }
    let cancelled = false;
    setLoadFailed(false);
    api.file
      .readBinary({ filePath: resolvedLocalPath })
      .then(({ dataUrl: url }) => {
        if (cancelled) return;
        if (url) {
          localImageCache.set(resolvedLocalPath, url);
          setDataUrl(url);
        } else {
          setLoadFailed(true);
        }
      })
      .catch(() => {
        if (!cancelled) setLoadFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [resolvedLocalPath]);

  const effectiveSrc = isLocal ? dataUrl : src;
  const editable = editor.isEditable;

  const applyMeta = () => {
    updateAttributes({ src: draftSrc.trim() || src, alt: draftAlt });
    setEditingMeta(false);
  };

  return (
    <NodeViewWrapper
      className={cn(
        "group relative my-3 flex flex-col items-start",
      )}
    >
      <div
        contentEditable={false}
        className={cn(
          "relative max-w-full overflow-hidden rounded-lg border transition-all",
          selected ? "border-accent ring-2 ring-accent/25" : "border-edge/70",
        )}
      >
        {loadFailed || (!effectiveSrc && !isLocal) ? (
          <div className="flex items-center gap-2 bg-surface-muted/60 px-3.5 py-3 text-xs text-content-subtle">
            <IconPhotoOff size={16} className="shrink-0" />
            <span className="truncate">{t("ide.mdWysiwyg.imageLoadFailed", { src: src || "—" })}</span>
          </div>
        ) : !effectiveSrc ? (
          <div className="h-32 w-56 animate-pulse bg-surface-muted/60" />
        ) : (
          <ImageWithPreview
            src={effectiveSrc}
            alt={alt}
            maxThumbnailHeight={460}
            maxThumbnailWidth={760}
          />
        )}

        {editable && (
          <div className="absolute right-2 top-2 flex items-center gap-1 rounded-md border border-edge/80 bg-surface/90 p-0.5 opacity-0 shadow-md backdrop-blur-sm transition-opacity group-hover:opacity-100">
            <button
              type="button"
              onClick={() => setEditingMeta((v) => !v)}
              title={t("ide.mdWysiwyg.imageAltPlaceholder")}
              className="rounded p-1 text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
            >
              <IconPencil size={12} />
            </button>
            <button
              type="button"
              onClick={deleteNode}
              title={t("common.delete")}
              className="rounded p-1 text-content-muted transition-colors hover:bg-danger/10 hover:text-danger"
            >
              <IconTrash size={12} />
            </button>
          </div>
        )}
      </div>

      {alt && !editingMeta && (
        <span contentEditable={false} className="mt-1 text-[11.5px] text-content-subtle">
          {alt}
        </span>
      )}

      {editingMeta && editable && (
        <div
          contentEditable={false}
          className="mt-2 flex w-full max-w-[460px] flex-col gap-1.5 rounded-lg border border-edge bg-surface p-2.5 shadow-lg"
        >
          <input
            type="text"
            value={draftSrc}
            onChange={(e) => setDraftSrc(e.target.value)}
            placeholder={t("ide.mdWysiwyg.imageSrcPlaceholder")}
            className="w-full rounded border border-edge bg-surface-input px-2 py-1 font-mono text-[11px] text-content focus:border-accent focus:outline-none"
          />
          <div className="flex items-center gap-1.5">
            <input
              type="text"
              value={draftAlt}
              onChange={(e) => setDraftAlt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  applyMeta();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  setEditingMeta(false);
                }
              }}
              placeholder={t("ide.mdWysiwyg.imageAltPlaceholder")}
              className="min-w-0 flex-1 rounded border border-edge bg-surface-input px-2 py-1 text-xs text-content focus:border-accent focus:outline-none"
            />
            <button
              type="button"
              onClick={applyMeta}
              className="inline-flex h-7 items-center gap-1 rounded bg-accent px-2 text-[11px] font-medium text-white hover:bg-accent/90"
            >
              <IconCheck size={12} />
            </button>
            <button
              type="button"
              onClick={() => setEditingMeta(false)}
              className="inline-flex h-7 items-center rounded px-1.5 text-content-subtle hover:bg-surface-hover hover:text-content"
            >
              <IconX size={12} />
            </button>
          </div>
        </div>
      )}
    </NodeViewWrapper>
  );
}

/** Image extension that resolves relative/local paths through `api.file.readBinary`
 *  and lets users inspect or edit alt/src inline. */
export const LocalImageExtension = Image.extend<LocalImageOptions>({
  addOptions() {
    const parent = this.parent?.();
    return {
      HTMLAttributes: {},
      resize: false,
      ...parent,
      inline: false,
      allowBase64: true,
      baseDir: null,
      projectPath: null,
    };
  },

  addNodeView() {
    return ReactNodeViewRenderer(LocalImageView);
  },
});
