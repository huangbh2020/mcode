/** In-memory store stub for the pi-import smoke — mirrors just the repo
 *  surface piSessionImport.ts consumes, with the same upsert/idempotency
 *  semantics the real better-sqlite3 layer provides. */
import type { MessageRecord, Project, Session } from "@contracts/session";

export const sessions = new Map<string, Session>();
export const messages = new Map<string, MessageRecord>();
export const settings = new Map<string, string>();
export const projects: Project[] = [];

export const SessionRepo = {
  get(id: string): Session | undefined {
    return sessions.get(id);
  },
  getSlim(id: string): Session | undefined {
    return sessions.get(id);
  },
  create(s: Session): void {
    sessions.set(s.id, { ...s });
  },
  delete(id: string): void {
    sessions.delete(id);
    for (const [mid, m] of messages) {
      if (m.sessionId === id) messages.delete(mid);
    }
  },
  updateTitle(id: string, title: string): void {
    const s = sessions.get(id);
    if (s) s.title = title;
  },
  updateSettings(id: string, patch: Partial<Pick<Session, "model" | "effort" | "permissionMode" | "providerId">>): void {
    const s = sessions.get(id);
    if (!s) return;
    Object.assign(s, patch);
    s.updatedAt = Date.now();
  },
  touch(id: string): void {
    const s = sessions.get(id);
    if (s) s.updatedAt = Date.now();
  },
  /** Mirrors the real repo: claudeSessionId of terminal-kind rows (optionally
   *  per provider) — the importer uses it to exclude terminal-owned pi
   *  sessions from import. */
  listTerminalClaudeSessionIds(providerId?: string): string[] {
    const out: string[] = [];
    for (const s of sessions.values()) {
      if (s.kind !== "terminal" || !s.claudeSessionId) continue;
      if (providerId && s.providerId !== providerId) continue;
      out.push(s.claudeSessionId);
    }
    return out;
  },
};

export const MessageRepo = {
  upsertMany(rows: MessageRecord[]): void {
    for (const r of rows) messages.set(r.id, { ...r });
  },
  deleteByIdPrefix(sessionId: string, prefix: string): void {
    for (const [id, m] of messages) {
      if (m.sessionId === sessionId && id.startsWith(prefix)) messages.delete(id);
    }
  },
  listBySession(sessionId: string): { messages: MessageRecord[]; hasMore: boolean } {
    const out: MessageRecord[] = [];
    for (const m of messages.values()) {
      if (m.sessionId === sessionId) out.push(m);
    }
    out.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
    return { messages: out, hasMore: false };
  },
};

export const ProjectRepo = {
  list(): Project[] {
    return projects;
  },
};

export const SettingRepo = {
  get(key: string): string | null {
    return settings.get(key) ?? null;
  },
  set(key: string, value: string): void {
    settings.set(key, value);
  },
};
