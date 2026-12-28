/**
 * IPC handlers for probing the user's local CLI binaries (claude / pi / codex).
 *
 * The managed download-on-demand runtime installer was removed — all agent
 * sessions now run the user's own installed CLI directly. The provider picker
 * queries these probes so unavailable or outdated CLIs are greyed out.
 */
import type { IpcMain } from "electron";
import {
  IPC,
  RuntimesClaudeCliSchema,
  RuntimesCodexCliSchema,
  RuntimesPiCliSchema,
  type ClaudeCliStatus,
} from "@contracts/ipc";
import {
  invalidateClaudeExecutableCache,
  MIN_CLAUDE_CLI_VERSION,
  compareVersions,
  probeClaudeCliVersion,
  resolveClaudeExecutableAsync,
} from "@main/lib/claudeExecutable.js";
import { getPiCliStatus } from "@main/lib/piExecutable.js";
import { getCodexCliStatus } from "@main/lib/codexExecutable.js";
import { awaitShellPathReady } from "@main/lib/shellPath.js";

export function registerRuntimesHandlers(ipcMain: IpcMain): void {
  ipcMain.handle(IPC.RUNTIMES_CLAUDE_CLI, async (_evt, raw) => {
    await awaitShellPathReady();
    const { force } = RuntimesClaudeCliSchema.parse(raw ?? {});
    if (force) invalidateClaudeExecutableCache();
    const executable = await resolveClaudeExecutableAsync();
    if (!executable) {
      const status: ClaudeCliStatus = {
        installed: false,
        minVersion: MIN_CLAUDE_CLI_VERSION,
        usable: false,
        reason: "not-installed",
      };
      return status;
    }
    const version = await probeClaudeCliVersion(executable, 8_000, force).catch(() => null);
    const tooOld = version !== null && compareVersions(version, MIN_CLAUDE_CLI_VERSION) < 0;
    const status: ClaudeCliStatus = {
      installed: true,
      path: executable.path,
      ...(version ? { version } : {}),
      minVersion: MIN_CLAUDE_CLI_VERSION,
      usable: !tooOld,
      ...(tooOld ? { reason: "too-old" as const } : {}),
    };
    return status;
  });

  ipcMain.handle(IPC.RUNTIMES_PI_CLI, async (_evt, raw) => {
    await awaitShellPathReady();
    const { force } = RuntimesPiCliSchema.parse(raw ?? {});
    return await getPiCliStatus(force ?? false);
  });

  ipcMain.handle(IPC.RUNTIMES_CODEX_CLI, async (_evt, raw) => {
    await awaitShellPathReady();
    const { force } = RuntimesCodexCliSchema.parse(raw ?? {});
    return await getCodexCliStatus(force ?? false);
  });
}
