/** In-memory repositories stub for the antigravity-acp smoke (no SQLite). */

const settings = new Map<string, string>();
const sessions = new Map<string, { id: string; antigravityAccountId: string | null }>();
const automations = new Map<string, { id: string; antigravityAccountId: string | null }>();

export const smokeRepoState = {
  settings,
  sessions,
  automations,
  reset(): void {
    settings.clear();
    sessions.clear();
    automations.clear();
  },
};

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
  get: (id: string) => sessions.get(id) ?? null,
  updateSettings: (id: string, patch: { antigravityAccountId?: string | null }): void => {
    const row = sessions.get(id);
    if (row && patch.antigravityAccountId !== undefined) {
      row.antigravityAccountId = patch.antigravityAccountId;
    }
  },
  clearAntigravityAccountId: (accountId: string): string[] => {
    const affected: string[] = [];
    for (const row of sessions.values()) {
      if (row.antigravityAccountId === accountId) {
        row.antigravityAccountId = null;
        affected.push(row.id);
      }
    }
    return affected;
  },
};

export const ProjectRepo = { list: (): unknown[] => [] };
export const MessageRepo = { hasAny: (): boolean => false };
export const AutomationRepo = {
  listDue: (): unknown[] => [],
  get: (id: string) => automations.get(id) ?? null,
  clearAntigravityAccountId: (accountId: string): string[] => {
    const affected: string[] = [];
    for (const row of automations.values()) {
      if (row.antigravityAccountId === accountId) {
        row.antigravityAccountId = null;
        affected.push(row.id);
      }
    }
    return affected;
  },
};
export { never as main, never as store };
