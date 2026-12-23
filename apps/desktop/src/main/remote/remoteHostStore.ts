/**
 * remoteHostStore — persists saved remote Mcode hosts on a desktop client.
 *
 * Stored under `remote.hosts` in the local SQLite settings table, same threat
 * model as `mobile.pairedDevices` (the DB lives in the user's own userData dir).
 */
import { SettingRepo } from "@main/store/repositories.js";
import { awaitDb } from "@main/store/db.js";
import {
  REMOTE_HOSTS_SETTING_KEY,
  type RemoteHost,
  type StoredRemoteHost,
} from "@contracts/mobile";

function readRaw(): StoredRemoteHost[] {
  try {
    const raw = SettingRepo.get(REMOTE_HOSTS_SETTING_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed as StoredRemoteHost[];
  } catch {
    return [];
  }
}

function writeRaw(list: StoredRemoteHost[]): void {
  SettingRepo.set(REMOTE_HOSTS_SETTING_KEY, JSON.stringify(list));
}

function stripToken(entry: StoredRemoteHost): RemoteHost {
  const { deviceToken: _token, ...pub } = entry;
  return pub;
}

export const remoteHostStore = {
  async list(): Promise<RemoteHost[]> {
    await awaitDb();
    return readRaw()
      .map(stripToken)
      .sort((a, b) => (b.lastConnectedAt || 0) - (a.lastConnectedAt || 0));
  },

  async getStored(hostId: string): Promise<StoredRemoteHost | null> {
    await awaitDb();
    return readRaw().find((h) => h.hostId === hostId) ?? null;
  },

  async upsert(entry: StoredRemoteHost): Promise<RemoteHost> {
    await awaitDb();
    const cleaned: StoredRemoteHost = {
      ...entry,
      endpoint: entry.endpoint.replace(/\/+$/, ""),
      name: entry.name.trim() || entry.hostId,
    };
    const list = readRaw();
    const idx = list.findIndex((h) => h.hostId === cleaned.hostId);
    if (idx >= 0) list[idx] = cleaned;
    else list.push(cleaned);
    writeRaw(list);
    return stripToken(cleaned);
  },

  async touch(hostId: string): Promise<void> {
    await awaitDb();
    const list = readRaw();
    const idx = list.findIndex((h) => h.hostId === hostId);
    if (idx < 0) return;
    list[idx] = { ...list[idx], lastConnectedAt: Date.now() };
    writeRaw(list);
  },

  async rename(hostId: string, name: string): Promise<void> {
    await awaitDb();
    const list = readRaw();
    const idx = list.findIndex((h) => h.hostId === hostId);
    if (idx < 0) return;
    list[idx] = { ...list[idx], name: name.trim().slice(0, 48) || list[idx].name };
    writeRaw(list);
  },

  async remove(hostId: string): Promise<void> {
    await awaitDb();
    const next = readRaw().filter((h) => h.hostId !== hostId);
    writeRaw(next);
  },
};
