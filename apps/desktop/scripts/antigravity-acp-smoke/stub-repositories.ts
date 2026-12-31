/** In-memory repositories stub for the antigravity-acp smoke (no SQLite). */

const settings = new Map<string, string>();

export const SettingRepo = {
  get: (key: string): string | null => settings.get(key) ?? null,
  set: (key: string, value: string): void => {
    settings.set(key, value);
  },
};

const never = (): never => {
  throw new Error("antigravity-acp-smoke: repositories stub method called");
};

export const SessionRepo = {
  get: (): null => null,
  updateSettings: (): void => {},
};

export const ProjectRepo = { list: (): unknown[] => [] };
export const MessageRepo = { hasAny: (): boolean => false };
export const AutomationRepo = {
  listDue: (): unknown[] => [],
  get: (): null => null,
};
export { never as main, never as store };
