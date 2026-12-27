/**
 * Resolves the active file-explorer workspace (`path`, `name`, `botId`).
 *
 * - Regular project session → the active project's `{ path, name, botId: null }`.
 * - Bot coordinator session (`projectId === BOT_HOME_PROJECT_ID` / `kind === "bot"`)
 *   → the active Bot's home directory (`~/.mcode/bots/<slug>`) and display name,
 *     so the right-hand Files panel, editor, and file search work directly against
 *     the Bot's directory instead of showing an empty "no project" state.
 */
import { useEffect, useMemo } from "react";
import { BOT_HOME_PROJECT_ID } from "@contracts/bot";
import { isWebTransport } from "@renderer/lib/api.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { resolveBotHomePath, useBotStore } from "@renderer/stores/botStore.js";

export interface ActiveFileWorkspace {
  path: string | null;
  name: string | null;
  botId: string | null;
}

export function useActiveFileWorkspace(): ActiveFileWorkspace {
  const activeProjectId = useSessionStore((s) => s.activeProjectId);
  const projects = useSessionStore((s) => s.projects);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const activeSession = useSessionStore((s) =>
    s.activeSessionId ? (s.getSessionById(s.activeSessionId) ?? null) : null,
  );
  const bots = useBotStore((s) => s.bots);
  const botsRoot = useBotStore((s) => s.botsRoot);
  const botsLoaded = useBotStore((s) => s.loaded);

  const isBotContext =
    activeProjectId === BOT_HOME_PROJECT_ID || activeSession?.kind === "bot";

  // Ensure the Bot roster + botsRoot are loaded even when the left sidebar
  // hasn't mounted yet (e.g. collapsed sidebar on a restored Bot tab).
  useEffect(() => {
    if (!botsLoaded && !isWebTransport && isBotContext) {
      void useBotStore.getState().loadBots();
    }
  }, [botsLoaded, isBotContext]);

  return useMemo<ActiveFileWorkspace>(() => {
    if (activeProjectId) {
      const proj = projects.find((p) => p.id === activeProjectId);
      if (proj) {
        return { path: proj.path, name: proj.name, botId: null };
      }
    }
    if (isBotContext) {
      const bot = activeSession?.botId
        ? (bots.find((b) => b.id === activeSession.botId) ?? null)
        : activeSessionId
          ? (bots.find((b) => b.homeSessionId === activeSessionId) ?? null)
          : null;
      if (bot) {
        const botPath = resolveBotHomePath(botsRoot, bot.slug);
        if (botPath) {
          return { path: botPath, name: bot.name, botId: bot.id };
        }
      }
    }
    return { path: null, name: null, botId: null };
  }, [activeProjectId, projects, isBotContext, activeSession, activeSessionId, bots, botsRoot]);
}
