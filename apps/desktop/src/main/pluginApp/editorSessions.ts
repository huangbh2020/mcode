/**
 * Plugin Platform v2 — Custom Editor Document Sync Engine (Phase 2.5, §7).
 *
 * Host retains ownership of file path, disk I/O, dirty state, Ctrl+S save, and
 * external-change detection. The plugin frame NEVER sees the file path — only
 * an opaque `sessionId`, `contentKind` (`"text" | "bytes"`), `version`, and
 * content payload (UTF-8 string or base64 for bytes, capped at 64MiB).
 *
 * Optimistic concurrency: `applyEdit({ baseVersion, content })` rejects with
 * `conflict` (including latest `{ version, content }`) if the host document
 * advanced due to an external/agent edit, letting the client's `editor.session`
 * run a 3-way merge or safely discard its draft.
 */
import { randomUUID } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import {
  PLUGIN_APP_LIMITS,
  isCustomEditorReadOnly,
  type PluginEditorOpenResult,
  type PluginHostErrorCode,
} from "@contracts/pluginApp";
import { getResolvedPluginApp } from "./store.js";

export interface PluginEditorSession {
  sessionId: string;
  pluginKey: string;
  editorId: string;
  filePath: string;
  contentKind: "text" | "bytes";
  readOnly: boolean;
  version: number;
  content: string;
  baselineContent: string;
  dirty: boolean;
  boundWebContentsId: number | null;
}

const sessions = new Map<string, PluginEditorSession>();
const pendingFlushes = new Map<
  string,
  { resolve: (acked: boolean) => void; timer: ReturnType<typeof setTimeout> }
>();

type EditorPushFn = (webContentsId: number, event: string, payload: unknown) => void;
let pushToGuest: EditorPushFn | null = null;

export function setEditorSessionPushFn(fn: EditorPushFn | null): void {
  pushToGuest = fn;
}

function readDiskContent(
  filePath: string,
  contentKind: "text" | "bytes",
): { ok: true; content: string } | { ok: false; code: PluginHostErrorCode; error: string } {
  let size: number;
  try {
    size = statSync(filePath).size;
  } catch (err) {
    return { ok: false, code: "action_failed", error: `Cannot stat file: ${(err as Error).message}` };
  }
  if (size > PLUGIN_APP_LIMITS.maxDocumentBytes) {
    return {
      ok: false,
      code: "too_large",
      error: `Document exceeds ${Math.round(PLUGIN_APP_LIMITS.maxDocumentBytes / (1024 * 1024))}MiB limit`,
    };
  }
  try {
    const buf = readFileSync(filePath);
    const content = contentKind === "bytes" ? buf.toString("base64") : buf.toString("utf8");
    return { ok: true, content };
  } catch (err) {
    return { ok: false, code: "action_failed", error: `Failed to read file: ${(err as Error).message}` };
  }
}

export function openPluginEditorSession(opts: {
  pluginKey: string;
  editorId: string;
  filePath: string;
  readOnly?: boolean;
}): PluginEditorOpenResult {
  const resolved = getResolvedPluginApp(opts.pluginKey);
  if (!resolved || !resolved.manifest || !resolved.info.enabled || !resolved.info.approved) {
    return { ok: false, errorCode: "not_permitted", error: "Plugin is not enabled or approved" };
  }
  if (!resolved.manifest.capabilities.includes("ui:editor")) {
    return { ok: false, errorCode: "not_permitted", error: 'Missing "ui:editor" capability' };
  }
  const editorDef = resolved.manifest.customEditors?.find((e) => e.id === opts.editorId);
  if (!editorDef) {
    return { ok: false, errorCode: "invalid_params", error: `Custom editor "${opts.editorId}" not found` };
  }

  const readRes = readDiskContent(opts.filePath, editorDef.contentKind);
  if (!readRes.ok) {
    return { ok: false, errorCode: readRes.code, error: readRes.error };
  }

  const sessionId = randomUUID();
  const session: PluginEditorSession = {
    sessionId,
    pluginKey: opts.pluginKey,
    editorId: opts.editorId,
    filePath: opts.filePath,
    contentKind: editorDef.contentKind,
    readOnly: Boolean(opts.readOnly) || isCustomEditorReadOnly(editorDef),
    version: 1,
    content: readRes.content,
    baselineContent: readRes.content,
    dirty: false,
    boundWebContentsId: null,
  };
  sessions.set(sessionId, session);

  return {
    ok: true,
    sessionId,
    version: session.version,
    contentKind: session.contentKind,
    readOnly: session.readOnly,
  };
}

export function bindEditorSessionGuest(sessionId: string, webContentsId: number): void {
  const s = sessions.get(sessionId);
  if (s) s.boundWebContentsId = webContentsId;
}

export function getPluginEditorSession(sessionId: string): PluginEditorSession | null {
  return sessions.get(sessionId) ?? null;
}

export function getDocumentSnapshotForGuest(sessionId: string): {
  sessionId: string;
  contentKind: "text" | "bytes";
  version: number;
  content: string;
  readOnly: boolean;
} | null {
  const s = sessions.get(sessionId);
  if (!s) return null;
  return {
    sessionId: s.sessionId,
    contentKind: s.contentKind,
    version: s.version,
    content: s.content,
    readOnly: s.readOnly,
  };
}

export function applyPluginEditorEdit(
  sessionId: string,
  baseVersion: number,
  content: string,
):
  | { ok: true; version: number; dirty: boolean }
  | {
      ok: false;
      code: PluginHostErrorCode;
      message: string;
      details?: { latestVersion: number; latestContent: string };
    } {
  const s = sessions.get(sessionId);
  if (!s) return { ok: false, code: "invalid_params", message: "Unknown editor session" };
  if (s.readOnly) return { ok: false, code: "not_permitted", message: "Document is read-only" };

  const byteLen =
    s.contentKind === "bytes"
      ? Buffer.byteLength(content, "base64")
      : Buffer.byteLength(content, "utf8");
  if (byteLen > PLUGIN_APP_LIMITS.maxDocumentBytes) {
    return {
      ok: false,
      code: "too_large",
      message: `Edit exceeds ${Math.round(PLUGIN_APP_LIMITS.maxDocumentBytes / (1024 * 1024))}MiB cap`,
    };
  }

  if (baseVersion !== s.version) {
    return {
      ok: false,
      code: "conflict",
      message: `Document version conflict: expected ${s.version}, got ${baseVersion}`,
      details: { latestVersion: s.version, latestContent: s.content },
    };
  }

  s.version += 1;
  s.content = content;
  s.dirty = s.content !== s.baselineContent;
  return { ok: true, version: s.version, dirty: s.dirty };
}

export function ackPluginEditorFlush(sessionId: string): void {
  const pending = pendingFlushes.get(sessionId);
  if (!pending) return;
  clearTimeout(pending.timer);
  pendingFlushes.delete(sessionId);
  pending.resolve(true);
}

/** Send `editor.flush` to the guest frame and wait up to `timeoutMs` (default 1000ms). */
export async function flushPluginEditorSession(
  sessionId: string,
  timeoutMs = 1000,
): Promise<{
  ok: boolean;
  timedOut?: boolean;
  content?: string;
  version?: number;
  dirty?: boolean;
  error?: string;
}> {
  const s = sessions.get(sessionId);
  if (!s) return { ok: false, error: "Editor session not found" };

  if (s.boundWebContentsId !== null && pushToGuest) {
    const acked = await new Promise<boolean>((resolve) => {
      const prev = pendingFlushes.get(sessionId);
      if (prev) {
        clearTimeout(prev.timer);
        prev.resolve(false);
      }
      const timer = setTimeout(() => {
        pendingFlushes.delete(sessionId);
        resolve(false);
      }, timeoutMs);
      pendingFlushes.set(sessionId, { resolve, timer });
      pushToGuest!(s.boundWebContentsId!, "editor.flush", {
        sessionId: s.sessionId,
        version: s.version,
      });
    });

    return {
      ok: true,
      timedOut: !acked,
      content: s.content,
      version: s.version,
      dirty: s.dirty,
    };
  }

  return { ok: true, timedOut: false, content: s.content, version: s.version, dirty: s.dirty };
}

export async function savePluginEditorSession(
  sessionId: string,
): Promise<{ ok: boolean; timedOut?: boolean; error?: string }> {
  const s = sessions.get(sessionId);
  if (!s) return { ok: false, error: "Editor session not found" };
  if (s.readOnly) return { ok: false, error: "Document is read-only" };

  const flushRes = await flushPluginEditorSession(sessionId, 1000);
  if (!flushRes.ok) return { ok: false, error: flushRes.error };

  try {
    if (s.contentKind === "bytes") {
      writeFileSync(s.filePath, Buffer.from(s.content, "base64"));
    } else {
      writeFileSync(s.filePath, s.content, "utf8");
    }
    s.baselineContent = s.content;
    s.dirty = false;
    return { ok: true, timedOut: flushRes.timedOut };
  } catch (err) {
    return { ok: false, error: `Failed to save file: ${(err as Error).message}` };
  }
}

export function reloadPluginEditorSession(
  sessionId: string,
): { ok: boolean; version?: number; error?: string } {
  const s = sessions.get(sessionId);
  if (!s) return { ok: false, error: "Editor session not found" };

  const readRes = readDiskContent(s.filePath, s.contentKind);
  if (!readRes.ok) return { ok: false, error: readRes.error };

  s.version += 1;
  s.content = readRes.content;
  s.baselineContent = readRes.content;
  s.dirty = false;

  if (s.boundWebContentsId !== null && pushToGuest) {
    pushToGuest(s.boundWebContentsId, "editor.document.changed", {
      sessionId: s.sessionId,
      version: s.version,
      content: s.content,
      contentKind: s.contentKind,
    });
  }
  return { ok: true, version: s.version };
}

export function closePluginEditorSession(sessionId: string): void {
  const pending = pendingFlushes.get(sessionId);
  if (pending) {
    clearTimeout(pending.timer);
    pendingFlushes.delete(sessionId);
    pending.resolve(false);
  }
  sessions.delete(sessionId);
}
