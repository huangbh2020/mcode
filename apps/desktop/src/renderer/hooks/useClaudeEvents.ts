import { useEffect } from "react";
import { api, isWebTransport } from "@renderer/lib/api.js";
import {
  notifyMobileForegroundWake,
  notifyMobileOffline,
} from "@renderer/lib/webApi.js";
import { translate } from "@renderer/lib/i18n/core.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { getBotChatSessions, useBotStore } from "@renderer/stores/botStore.js";
import { useToastStore } from "@renderer/stores/toastStore.js";

/** Subscribe to the main->renderer push channels for the app's lifetime.
 * Mount once, at the root. Routes each event into the session store.
 *
 * Three channel groups:
 *  - `claude:event` - the agent stream (assistant text, tool calls, turn
 *    boundaries, etc.) -> `ingestEvent`.
 *  - `session:titleUpdated` - the background auto title-gen routine overwrote
 *    a session's title in the DB; patch the in-memory lists -> `applySessionTitleUpdate`.
 *  - `window:focusChanged` + `visibilitychange` - the app gained/lost focus or
 *    the tab was hidden/shown. Fed into `setWindowFocused` so the notification
 *    layer knows whether a background event warrants an OS notification. */
export function useClaudeEvents(): void {
  const ingest = useSessionStore((s) => s.ingestEvent);
  const applySessionTitleUpdate = useSessionStore((s) => s.applySessionTitleUpdate);
  const setWindowFocused = useSessionStore((s) => s.setWindowFocused);
  const openTab = useSessionStore((s) => s.openTab);

  useEffect(() => {
    const off = api.on.claudeEvent((msg) => {
      ingest(msg.event);
    });
    return off;
  }, [ingest]);

  useEffect(() => {
    const off = api.on.sessionTitleUpdated((msg) => {
      applySessionTitleUpdate(msg.sessionId, msg.title);
    });
    return off;
  }, [applySessionTitleUpdate]);

  // Window focus (Electron-level: app switch / minimize / restore).
  useEffect(() => {
    const off = api.on.windowFocusChanged((msg) => {
      // When the window is focused, the visible tab is by definition "seen".
      // document.hidden is the complementary signal for tab-hide in browsers,
      // but in Electron the focus event already covers the common cases.
      setWindowFocused(msg.focused);
    });
    return off;
  }, [setWindowFocused]);

  // Document visibility (renderer-level: the webContents is the active tab
  // in its OS window). On macOS this fires when the window is fully occluded
  // by another window even without an app switch. Combined with the Electron
  // focus signal above, this gives us a reliable "is the user looking?" read.
  useEffect(() => {
    const onVis = () => {
      const visible = !document.hidden;
      setWindowFocused(visible);
      // On mobile web, returning from lock screen / another app can leave a
      // half-open EventSource frozen. Probe and rebuild immediately so the
      // server replays runningSnapshot + pending approvals/questions.
      if (isWebTransport && visible) {
        notifyMobileForegroundWake();
      }
    };
    const onOnline = () => {
      if (isWebTransport) notifyMobileForegroundWake();
    };
    const onOffline = () => {
      if (isWebTransport) notifyMobileOffline();
    };
    document.addEventListener("visibilitychange", onVis);
    if (isWebTransport) {
      window.addEventListener("online", onOnline);
      window.addEventListener("offline", onOffline);
    }
    // Seed the initial state.
    setWindowFocused(!document.hidden);
    return () => {
      document.removeEventListener("visibilitychange", onVis);
      if (isWebTransport) {
        window.removeEventListener("online", onOnline);
        window.removeEventListener("offline", onOffline);
      }
    };
  }, [setWindowFocused]);

  // OS notification click - main has already focused the window; navigate to
  // the session (or directly to the Bot `needs-you` item card).
  useEffect(() => {
    const off = api.on.notificationFocusSession((msg) => {
      if (msg.botId) {
        void useBotStore.getState().openBotNeedsYou(msg.botId, msg.itemId);
      } else {
        void openTab(msg.sessionId);
      }
    });
    return off;
  }, [openTab]);

  // Bot lifecycle / files / items / channel / needs-you updates pushed from main.
  useEffect(() => {
    const off = api.on.botEvent((msg) => {
      const botState = useBotStore.getState();
      botState.handleBotEvent(msg.botId, msg.kind, msg.needsYou);

      if (msg.kind === "needs-you" && msg.needsYou) {
        const ny = msg.needsYou;
        const sessionState = useSessionStore.getState();
        if (!sessionState.isWindowFocused) return;
        const bot = botState.bots.find((b) => b.id === ny.botId);
        const activeSid = sessionState.activeSessionId;
        const botChats = getBotChatSessions(
          bot,
          botState.sessionsByBot[ny.botId],
          sessionState.orchWorkersById,
        );
        const isViewingThisBot =
          activeSid != null &&
          (activeSid === ny.sourceSessionId ||
            activeSid === bot?.homeSessionId ||
            botChats.some((c) => c.id === activeSid));
        if (isViewingThisBot) return;

        const botName = bot?.name ?? "Bot";
        const body = `#${ny.number} ${ny.title}${ny.firstQuestion ? ` — ${ny.firstQuestion}` : ""}`;
        useToastStore.getState().push({
          kind: "warning",
          title: translate(sessionState.locale, "bots.needsYou.toastTitle", { name: botName }),
          body,
          sessionId: ny.sourceSessionId,
          dedupKey: `bot-needs-you:${ny.id}`,
          onClick: () => {
            void useBotStore.getState().openBotNeedsYou(ny.botId, ny.id);
          },
        });
      }
    });
    return off;
  }, []);
}
