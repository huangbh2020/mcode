/**
 * Encrypted secret store for Bot external IM channels (e.g. DingTalk AppSecret).
 *
 * Follows the exact same `safeStorage`-encrypted-first + plaintext-fallback
 * pattern as `apps/desktop/src/main/notifications/webhooks/store.ts`.
 * Secrets are keyed by `${botId}:${channelId}` and NEVER returned over IPC.
 */
import { safeStorage } from "electron";
import { SettingRepo } from "@main/store/repositories.js";
import { log } from "@main/lib/logger.js";

const BOT_CHANNEL_SECRETS_ENC_KEY = "bots.channelSecrets.enc.v1";
const BOT_CHANNEL_SECRETS_PLAIN_KEY = "bots.channelSecrets.v1";

export interface BotChannelSecretEntry {
  clientSecret?: string;
}

type SecretMap = Record<string, BotChannelSecretEntry>;

function keyOf(botId: string, channelId: string): string {
  return `${botId}:${channelId}`;
}

function readSecretMap(): SecretMap {
  let raw: string | null = null;
  try {
    const enc = SettingRepo.get(BOT_CHANNEL_SECRETS_ENC_KEY);
    if (enc && safeStorage.isEncryptionAvailable()) {
      const plain = safeStorage.decryptString(Buffer.from(enc, "base64"));
      if (plain) raw = plain;
    }
  } catch (err) {
    log.warn(`bot-channel-store: decrypt failed, falling back: ${(err as Error).message}`);
  }
  if (!raw) {
    raw = SettingRepo.get(BOT_CHANNEL_SECRETS_PLAIN_KEY) || null;
  }
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as SecretMap;
  } catch {
    return {};
  }
}

function writeSecretMap(map: SecretMap): void {
  const json = JSON.stringify(map);
  try {
    if (safeStorage.isEncryptionAvailable()) {
      SettingRepo.set(
        BOT_CHANNEL_SECRETS_ENC_KEY,
        safeStorage.encryptString(json).toString("base64"),
      );
      if (SettingRepo.get(BOT_CHANNEL_SECRETS_PLAIN_KEY)) {
        SettingRepo.set(BOT_CHANNEL_SECRETS_PLAIN_KEY, "");
      }
      return;
    }
  } catch (err) {
    log.warn(`bot-channel-store: encrypt failed (storing plaintext): ${(err as Error).message}`);
  }
  SettingRepo.set(BOT_CHANNEL_SECRETS_PLAIN_KEY, json);
}

export function getChannelSecret(botId: string, channelId: string): BotChannelSecretEntry | null {
  const map = readSecretMap();
  return map[keyOf(botId, channelId)] ?? null;
}

export function hasChannelSecret(botId: string, channelId: string): boolean {
  const entry = getChannelSecret(botId, channelId);
  return Boolean(entry?.clientSecret?.trim());
}

export function setChannelSecret(
  botId: string,
  channelId: string,
  secret: BotChannelSecretEntry,
): void {
  const map = readSecretMap();
  map[keyOf(botId, channelId)] = secret;
  writeSecretMap(map);
}

export function deleteChannelSecret(botId: string, channelId: string): void {
  const map = readSecretMap();
  const k = keyOf(botId, channelId);
  if (!(k in map)) return;
  delete map[k];
  writeSecretMap(map);
}

export function deleteAllSecretsForBot(botId: string): void {
  const map = readSecretMap();
  const prefix = `${botId}:`;
  let changed = false;
  for (const k of Object.keys(map)) {
    if (k.startsWith(prefix)) {
      delete map[k];
      changed = true;
    }
  }
  if (changed) writeSecretMap(map);
}
