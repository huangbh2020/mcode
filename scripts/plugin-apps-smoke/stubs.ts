/** Headless stubs for `scripts/plugin-apps-smoke`. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const settings = new Map<string, string>();

export const SettingRepo = {
  get(key: string): string | null {
    return settings.has(key) ? (settings.get(key) ?? null) : null;
  },
  set(key: string, value: string): void {
    settings.set(key, value);
  },
  _reset(): void {
    settings.clear();
  },
};

export const MCODE_CONFIG_DIR = mkdtempSync(path.join(tmpdir(), "mcode-plugin-smoke-cfg-"));
export const PLUGINS_ROOT = path.join(MCODE_CONFIG_DIR, "plugins");

export function findMarketplaceManifestFile(): string | null {
  return null;
}
