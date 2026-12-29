/**
 * Scopes `FilesPanel` descendants (`FileTree`, `OpenTabsBar`, `FileEditor`)
 * to an explicit workspace bucket key and root path when viewing files inside
 * a Bot conversation. Outside a provider (regular project sessions, center
 * editors, etc.) `useFilesScope()` falls back to `activeProjectId` with
 * `forceSidebar: false`, guaranteeing zero behavior change for normal chats.
 */
import { createContext, useContext } from "react";
import { useSessionStore } from "@renderer/stores/sessionStore.js";

export interface FilesWorkspaceScope {
  /** Bucket key indexing `ideOpenFilesByProject`, `ideActiveFileByProject`,
   *  `ideExpandedDirsByProject`, `ideFileViewModeByProject`, etc. */
  bucketKey: string | null;
  /** Effective root directory path for this file workspace. */
  rootPath: string | null;
  /** When true (Bot right-panel preview), file opens/switches stay inside the
   *  right sidebar/peek drawer and never hijack `centerTabFocus`. */
  forceSidebar: boolean;
  /** True when rendered inside a Bot chat context. */
  isBotContext: boolean;
  /** Active Bot id when inside a Bot chat context. */
  botId: string | null;
}

const FilesWorkspaceContext = createContext<FilesWorkspaceScope | null>(null);

export const FilesWorkspaceProvider = FilesWorkspaceContext.Provider;

/** Read the effective file-workspace scope. Returns the nearest provider's
 *  scope when mounted inside `FilesPanel` in a Bot chat, otherwise falls back
 *  to the store's `activeProjectId` with `forceSidebar: false`. */
export function useFilesScope(): FilesWorkspaceScope {
  const ctx = useContext(FilesWorkspaceContext);
  const activeProjectId = useSessionStore((s) => s.activeProjectId);
  if (ctx) return ctx;
  return {
    bucketKey: activeProjectId,
    rootPath: null,
    forceSidebar: false,
    isBotContext: false,
    botId: null,
  };
}
