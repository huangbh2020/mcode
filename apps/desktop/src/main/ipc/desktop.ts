/**
 * IPC handlers for Mcode's built-in desktop control capability
 * (`mcode-desktop`, backed by `cua-driver`).
 */
import type { IpcMain } from "electron";
import {
  IPC,
  DesktopStatusSchema,
  DesktopInstallSchema,
  DesktopInstallLocalSchema,
  DesktopSaveTrustedAppsSchema,
} from "@contracts/ipc";
import {
  checkDesktopDriverUpdate,
  getDesktopDriverStatus,
  installDesktopDriver,
  installDesktopDriverLocal,
  resumeDesktopControl,
  rollbackDesktopDriver,
  triggerDesktopEmergencyStop,
  uninstallDesktopDriver,
} from "@main/desktop/desktopService.js";
import {
  listGlobalTrustedDesktopApps,
  saveGlobalTrustedDesktopApps,
} from "@main/desktop/desktopAppGate.js";

export function registerDesktopHandlers(ipcMain: IpcMain): void {
  ipcMain.handle(IPC.DESKTOP_STATUS, async (_evt, raw) => {
    const input = raw ? DesktopStatusSchema.parse(raw) : {};
    return getDesktopDriverStatus(Boolean(input.force));
  });

  ipcMain.handle(IPC.DESKTOP_CHECK_UPDATE, async () => {
    return checkDesktopDriverUpdate();
  });

  ipcMain.handle(IPC.DESKTOP_INSTALL, async (_evt, raw) => {
    const input = raw ? DesktopInstallSchema.parse(raw) : {};
    return installDesktopDriver(input.version);
  });

  ipcMain.handle(IPC.DESKTOP_INSTALL_LOCAL, async (_evt, raw) => {
    const input = DesktopInstallLocalSchema.parse(raw);
    return installDesktopDriverLocal(input.filePath);
  });

  ipcMain.handle(IPC.DESKTOP_UNINSTALL, async () => {
    return uninstallDesktopDriver();
  });

  ipcMain.handle(IPC.DESKTOP_ROLLBACK, async () => {
    return rollbackDesktopDriver();
  });

  ipcMain.handle(IPC.DESKTOP_TRUSTED_APPS_LIST, async () => {
    return { apps: listGlobalTrustedDesktopApps() };
  });

  ipcMain.handle(IPC.DESKTOP_TRUSTED_APPS_SAVE, async (_evt, raw) => {
    const input = DesktopSaveTrustedAppsSchema.parse(raw);
    return { apps: saveGlobalTrustedDesktopApps(input.apps) };
  });

  ipcMain.handle(IPC.DESKTOP_EMERGENCY_STOP, async () => {
    await triggerDesktopEmergencyStop();
    return { ok: true };
  });

  ipcMain.handle(IPC.DESKTOP_RESUME, async () => {
    resumeDesktopControl();
    return { ok: true };
  });
}
