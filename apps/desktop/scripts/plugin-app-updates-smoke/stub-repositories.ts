/**
 * Smoke-test stub for @main/store/repositories.js — an in-memory SettingRepo.
 * The real module pulls in better-sqlite3 (Electron ABI) + electron's `app`;
 * the plugin-app store only touches SettingRepo.get/set, so this keeps the
 * bundle headless.
 */
const store = new Map<string, string>();

export const SettingRepo = {
  get(key: string): string | null {
    return store.get(key) ?? null;
  },
  getMany(keys: string[]): Record<string, string | null> {
    const out: Record<string, string | null> = {};
    for (const k of keys) out[k] = store.get(k) ?? null;
    return out;
  },
  set(key: string, value: string): void {
    store.set(key, value);
  },
};
