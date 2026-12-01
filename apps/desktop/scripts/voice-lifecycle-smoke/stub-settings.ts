/**
 * esbuild-alias stub for `@main/store/repositories.js` — the real module
 * opens the SQLite database (electron-only better-sqlite3 ABI). The smoke
 * only needs the voice settings round-trip, so the settings table is faked
 * with a plain Map.
 */
const settings = new Map<string, string>();

export const SettingRepo = {
  get(key: string): string | null {
    return settings.has(key) ? settings.get(key)! : null;
  },
  set(key: string, value: string): void {
    settings.set(key, value);
  },
  delete(key: string): void {
    settings.delete(key);
  },
  /** Test hook — lets the smoke seed the "last dictated at" timestamp. */
  __seed(key: string, value: string): void {
    settings.set(key, value);
  },
  __clear(): void {
    settings.clear();
  },
};
