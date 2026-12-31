import { tmpdir } from "node:os";

export const app = {
  isPackaged: false,
  getPath: () => tmpdir(),
};

export const shell = {
  openExternal: (): Promise<void> => Promise.resolve(),
};

export const safeStorage = {
  isEncryptionAvailable: () => false,
  encryptString: (s: string) => Buffer.from(s, "utf8"),
  decryptString: (b: Buffer) => b.toString("utf8"),
};

export const nativeTheme = {
  shouldUseDarkColors: false,
  on: () => undefined,
  off: () => undefined,
};

export const BrowserWindow = class {
  static fromWebContents() {
    return null;
  }
  static getAllWindows() {
    return [];
  }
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
  writeText: () => {},
};

export const ipcMain = {
  handle: () => {},
  on: () => {},
};

export const Menu = {
  buildFromTemplate: () => ({ popup: () => {} }),
};

export class WebContentsView {}
