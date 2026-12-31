/**
 * Plugin Platform v2 — Phase 2.5 Custom Editor preview pane (§7).
 *
 * Mounted inside `FileEditor` when a file's extension matches an enabled
 * plugin's `customEditors[]` entry (and is not claimed by a higher-priority
 * built-in viewer like `.md`/`.pdf`/image/video).
 *
 * Host opens an opaque `editorSession` in main (plugin never receives
 * `filePath`), mounts the isolated `<webview>`, wires Ctrl+S → `editorSave`
 * (which issues `editor.flush` with 1s timeout), and cleans up on unmount.
 */
import { useCallback, useEffect, useState } from "react";
import { api } from "@renderer/lib/api.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { useToastStore } from "@renderer/stores/toastStore.js";
import { Button } from "@renderer/components/ui/index.js";
import { IconDeviceFloppy, IconRefresh } from "@renderer/lib/icons.js";
import { isCustomEditorReadOnly, type PluginAppCustomEditor } from "@contracts/ipc";
import { PluginPanelWebview } from "./PluginPanelWebview.js";

export interface PluginCustomEditorPaneProps {
  pluginKey: string;
  editor: PluginAppCustomEditor;
  filePath: string;
  readOnly?: boolean;
}

export function PluginCustomEditorPane({
  pluginKey,
  editor,
  filePath,
  readOnly = false,
}: PluginCustomEditorPaneProps) {
  const { t } = useI18n();
  const effectiveReadOnly = readOnly || isCustomEditorReadOnly(editor);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let active = true;
    let openedId: string | null = null;
    setSessionId(null);
    setError(null);

    void api.pluginApps
      .editorOpen({
        pluginKey,
        editorId: editor.id,
        filePath,
        readOnly: effectiveReadOnly,
      })
      .then((res) => {
        if (!active) {
          if (res.sessionId) void api.pluginApps.editorClose({ sessionId: res.sessionId });
          return;
        }
        if (!res.ok || !res.sessionId) {
          setError(res.error ?? t("layout.pluginEditor.loadFailed"));
          return;
        }
        openedId = res.sessionId;
        setSessionId(res.sessionId);
      })
      .catch((err: unknown) => {
        if (active) setError(err instanceof Error ? err.message : String(err));
      });

    return () => {
      active = false;
      if (openedId) {
        void api.pluginApps.editorClose({ sessionId: openedId });
      }
    };
  }, [pluginKey, editor.id, filePath, effectiveReadOnly, t]);

  const handleSave = useCallback(async () => {
    if (!sessionId || effectiveReadOnly || saving) return;
    setSaving(true);
    try {
      const res = await api.pluginApps.editorSave({ sessionId });
      if (!res.ok) {
        useToastStore.getState().push({
          kind: "error",
          title: res.error ?? t("ide.editor.saveFailed"),
        });
      } else if (res.timedOut) {
        useToastStore.getState().push({
          kind: "warning",
          title: t("layout.pluginEditor.flushTimeout"),
        });
      }
    } finally {
      setSaving(false);
    }
  }, [sessionId, effectiveReadOnly, saving, t]);

  const handleReload = useCallback(async () => {
    if (!sessionId) return;
    const res = await api.pluginApps.editorReload({ sessionId });
    if (!res.ok && res.error) {
      useToastStore.getState().push({ kind: "error", title: res.error });
    }
  }, [sessionId]);

  useEffect(() => {
    if (effectiveReadOnly) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void handleSave();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [effectiveReadOnly, handleSave]);

  if (error) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-xs text-danger">
        {error}
      </div>
    );
  }

  if (!sessionId) {
    return <div className="flex h-full items-center justify-center p-6 text-xs text-content-subtle">…</div>;
  }

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-surface">
      <div className="flex shrink-0 items-center justify-end gap-1.5 border-b border-edge bg-surface-muted/25 px-2.5 py-1">
        <Button size="sm" variant="ghost" className="h-6 gap-1 px-2 text-xs" onClick={() => void handleReload()}>
          <IconRefresh size={12} />
          {t("layout.pluginEditor.reload")}
        </Button>
        {!effectiveReadOnly && (
          <Button
            size="sm"
            variant="secondary"
            className="h-6 gap-1 px-2 text-xs"
            disabled={saving}
            onClick={() => void handleSave()}
          >
            <IconDeviceFloppy size={12} />
            {t("layout.pluginEditor.save")}
          </Button>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-hidden">
        <PluginPanelWebview
          key={sessionId}
          pluginKey={pluginKey}
          entry={editor.entry}
          surface="editor"
          targetId={editor.id}
          editorSessionId={sessionId}
          className="h-full w-full"
        />
      </div>
    </div>
  );
}
