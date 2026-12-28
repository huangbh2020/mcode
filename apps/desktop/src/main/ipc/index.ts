import { ipcMain, type IpcMain } from "electron";
import { IPC } from "@contracts/ipc";
import { awaitDb } from "@main/store/db.js";
import { registerProjectHandlers } from "./projects.js";
import { registerClaudeHandlers } from "./claude.js";
import { registerDialogHandlers } from "./dialog.js";
import { registerCustomModelHandlers } from "./customModel.js";
import { registerPiModelsHandlers } from "./piModels.js";
import { registerCodexModelsHandlers } from "./codexModels.js";
import { registerOpenCodeHandlers } from "./opencodeModels.js";
import { registerAntigravityHandlers } from "./antigravity.js";
import { registerThemeHandlers } from "./theme.js";
import { registerFontHandlers } from "./fonts.js";
import { registerFileHandlers } from "./files.js";
import { registerRgHandlers } from "./rg.js";
import { registerGitHandlers } from "./git.js";
import { registerGithubHandlers } from "./github.js";
import { registerTerminalHandlers } from "./terminal.js";
import { registerAppHandlers } from "./app.js";
import { registerShellHandlers } from "./shell.js";
import { registerUpdaterHandlers } from "./updater.js";
import { registerSkillsHandlers } from "./skills.js";
import { registerMcpHandlers } from "./mcp.js";
import { registerOutputStyleHandlers } from "./outputStyle.js";
import { registerUsageHandlers } from "./usage.js";
import { registerLspHandlers } from "./lsp.js";
import { registerRuntimesHandlers } from "./runtimes.js";
import { registerPluginAppsHandlers } from "./pluginApps.js";
import { registerBrowserHandlers } from "./browser.js";
import { registerNotificationHandlers } from "./notifications.js";
import { registerMobileHandlers } from "./mobile.js";
import { registerRemoteHostsHandlers } from "./remoteHosts.js";
import { registerRelayHandlers } from "./relay.js";
import { registerAutomationHandlers } from "./automation.js";
import { registerDesktopHandlers } from "./desktop.js";
import { registerBotsHandlers } from "./bots.js";

/**
 * Wrap `ipcMain` so every `handle()` registration automatically awaits DB
 * readiness before invoking the handler. This decouples window creation from
 * DB init: the renderer may fire IPC before the DB finishes opening, and those
 * calls simply queue on `awaitDb()` instead of hitting the "getDb() called
 * before initDb() resolved" throw. Once the DB is ready the promise is
 * already resolved, so the guard is a no-op for all subsequent calls.
 *
 * Only `handle` (DB-guarded) and `on` (direct passthrough, e.g. fire-and-forget
 * logging channels) are exposed on the wrapper; the register* functions use
 * nothing else from IpcMain.
 */
function createDbGuardedIpc(target: IpcMain): IpcMain {
  const wrapped: Pick<IpcMain, "handle" | "on"> = {
    handle(channel, handler) {
      target.handle(channel, async (event, raw) => {
        await awaitDb();
        return handler(event, raw);
      });
    },
    on(channel, listener) {
      target.on(channel, listener);
      return wrapped as unknown as IpcMain;
    },
  };
  return wrapped as unknown as IpcMain;
}

/** Register all renderer->main IPC handlers. */
export function registerIpcHandlers(): void {
  const ipc = createDbGuardedIpc(ipcMain);
  registerProjectHandlers(ipc);
  registerClaudeHandlers(ipc);
  registerDialogHandlers(ipc);
  registerCustomModelHandlers(ipc);
  registerPiModelsHandlers(ipc);
  registerCodexModelsHandlers(ipc);
  registerOpenCodeHandlers(ipc);
  registerAntigravityHandlers(ipc);
  registerThemeHandlers(ipc);
  registerFontHandlers(ipc);
  registerFileHandlers(ipc);
  registerRgHandlers(ipc);
  registerGitHandlers(ipc);
  registerGithubHandlers(ipc);
  registerTerminalHandlers(ipc);
  registerAppHandlers(ipc);
  registerShellHandlers(ipc);
  registerUpdaterHandlers(ipc);
  registerSkillsHandlers(ipc);
  registerMcpHandlers(ipc);
  registerOutputStyleHandlers(ipc);
  registerUsageHandlers(ipc);
  registerLspHandlers(ipc);
  registerRuntimesHandlers(ipc);
  registerPluginAppsHandlers(ipc);
  registerBrowserHandlers(ipc);
  registerNotificationHandlers(ipc);
  registerMobileHandlers(ipc);
  registerRemoteHostsHandlers(ipc);
  registerRelayHandlers(ipc);
  registerAutomationHandlers(ipc);
  registerDesktopHandlers(ipc);
  registerBotsHandlers(ipc);
}

// Re-export channel constants so handlers stay aligned with the contract.
export { IPC };
