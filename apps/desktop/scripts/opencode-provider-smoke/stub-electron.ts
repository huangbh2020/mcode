/** Electron stub for headless Node smoke runs (externalArtifacts / desktopService
 *  import electron transitively when OpencodeProvider is bundled). */
import { tmpdir } from "node:os";

export const app = {
  getPath: () => tmpdir(),
  isPackaged: false,
};
export const shell = {
  openExternal: async () => undefined,
  showItemInFolder: () => undefined,
  openPath: async () => "",
};
export const nativeTheme = {
  shouldUseDarkColors: false,
  on: () => undefined,
  off: () => undefined,
};
export const screen = {
  getPrimaryDisplay: () => ({ workAreaSize: { width: 1920, height: 1080 }, scaleFactor: 1 }),
  getAllDisplays: () => [],
};
export const BrowserWindow = class {
  static fromWebContents() {
    return null;
  }
  static getAllWindows() {
    return [];
  }
};
export const ipcMain = {
  handle: () => undefined,
  on: () => undefined,
  removeHandler: () => undefined,
};
export const dialog = {
  showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
  showSaveDialog: async () => ({ canceled: true }),
  showMessageBox: async () => ({ response: 0 }),
};
export const session = {
  defaultSession: {},
  fromPartition: () => ({}),
  fromPath: () => ({}),
};
export const clipboard = {
  readText: () => "",
  writeText: () => undefined,
};
export const Menu = {
  buildFromTemplate: () => ({ popup: () => undefined }),
  setApplicationMenu: () => undefined,
};
export const safeStorage = {
  isEncryptionAvailable: () => false,
  encryptString: (s: string) => Buffer.from(s),
  decryptString: (b: Buffer) => b.toString(),
};
export const WebContentsView = class {};
export const desktopCapturer = {
  getSources: async () => [],
};
export const nativeImage = {
  createEmpty: () => ({}),
  createFromBuffer: () => ({}),
  createFromPath: () => ({}),
};
