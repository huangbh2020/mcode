/** In-memory BotRepo stub for the antigravity-acp smoke (no SQLite). */

const bots = new Map<string, { id: string; antigravityAccountId: string | null }>();

export const smokeBotRepoState = {
  bots,
  reset(): void {
    bots.clear();
  },
};

export const BotRepo = {
  get: (id: string) => bots.get(id) ?? null,
  clearAntigravityAccountId: (accountId: string): string[] => {
    const affected: string[] = [];
    for (const row of bots.values()) {
      if (row.antigravityAccountId === accountId) {
        row.antigravityAccountId = null;
        affected.push(row.id);
      }
    }
    return affected;
  },
};
