/**
 * Persistent storage for outbound webhook notification channels.
 *
 * Uses the same safeStorage-encrypted-first + plaintext-fallback pattern as
 * `chromeRelay.ts` because webhook URLs carry access tokens and signing secrets.
 * Channels are validated individually on read so one malformed or future-kind
 * entry never wipes the rest.
 */
import { safeStorage } from "electron";
import {
  WEBHOOK_CHANNELS_ENC_SETTING_KEY,
  WEBHOOK_CHANNELS_SETTING_KEY,
  WebhookChannelSchema,
  type WebhookChannel,
  type WebhookChannelSaveInput,
} from "@contracts/webhook";
import { SettingRepo } from "@main/store/repositories.js";
import { uid } from "@main/utils.js";
import { log } from "@main/lib/logger.js";

function readRawJson(): string | null {
  try {
    const enc = SettingRepo.get(WEBHOOK_CHANNELS_ENC_SETTING_KEY);
    if (enc && safeStorage.isEncryptionAvailable()) {
      const plain = safeStorage.decryptString(Buffer.from(enc, "base64"));
      if (plain) return plain;
    }
  } catch (err) {
    log.warn(`webhook store: decrypt failed, falling back to plaintext: ${(err as Error).message}`);
  }
  const plain = SettingRepo.get(WEBHOOK_CHANNELS_SETTING_KEY);
  return plain || null;
}

function writeRawJson(json: string): void {
  try {
    if (safeStorage.isEncryptionAvailable()) {
      SettingRepo.set(
        WEBHOOK_CHANNELS_ENC_SETTING_KEY,
        safeStorage.encryptString(json).toString("base64"),
      );
      if (SettingRepo.get(WEBHOOK_CHANNELS_SETTING_KEY)) {
        SettingRepo.set(WEBHOOK_CHANNELS_SETTING_KEY, "");
      }
      return;
    }
  } catch (err) {
    log.warn(`webhook store: encrypt failed (storing plaintext): ${(err as Error).message}`);
  }
  SettingRepo.set(WEBHOOK_CHANNELS_SETTING_KEY, json);
}

/** Return all valid persisted webhook channels (ordered oldest-first / insertion order). */
export function listWebhookChannels(): WebhookChannel[] {
  const raw = readRawJson();
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: WebhookChannel[] = [];
    for (const item of parsed) {
      const res = WebhookChannelSchema.safeParse(item);
      if (res.success) {
        out.push(res.data);
      } else {
        log.warn(`webhook store: skipped invalid channel entry: ${res.error.message}`);
      }
    }
    return out;
  } catch (err) {
    log.warn(`webhook store: failed to parse stored channels: ${(err as Error).message}`);
    return [];
  }
}

export function getWebhookChannel(id: string): WebhookChannel | null {
  return listWebhookChannels().find((c) => c.id === id) ?? null;
}

function buildChannelFromInput(
  input: WebhookChannelSaveInput,
  id: string,
  createdAt: number,
  updatedAt: number,
): WebhookChannel {
  const base = {
    id,
    name: input.name,
    enabled: input.enabled,
    allowAiAutoSend: input.allowAiAutoSend ?? false,
    createdAt,
    updatedAt,
  };
  switch (input.kind) {
    case "dingtalk":
      return { ...base, kind: "dingtalk", config: input.config };
    case "feishu":
      return { ...base, kind: "feishu", config: input.config };
    case "wecom":
      return { ...base, kind: "wecom", config: input.config };
    case "generic":
      return { ...base, kind: "generic", config: input.config };
  }
}

/** Create or update a webhook channel. Returns the saved channel and updated list. */
export function saveWebhookChannel(
  input: WebhookChannelSaveInput,
): { channel: WebhookChannel; channels: WebhookChannel[] } {
  const channels = listWebhookChannels();
  const now = Date.now();

  if (input.id) {
    const idx = channels.findIndex((c) => c.id === input.id);
    if (idx === -1) {
      throw new Error(`webhook channel not found: ${input.id}`);
    }
    const prev = channels[idx];
    const updated = buildChannelFromInput(input, prev.id, prev.createdAt, now);
    const next = [...channels];
    next[idx] = updated;
    writeRawJson(JSON.stringify(next));
    return { channel: updated, channels: next };
  }

  const created = buildChannelFromInput(input, uid("wh_"), now, now);
  const next = [...channels, created];
  writeRawJson(JSON.stringify(next));
  return { channel: created, channels: next };
}

/** Delete a webhook channel by id. Returns the remaining channels. */
export function deleteWebhookChannel(id: string): WebhookChannel[] {
  const channels = listWebhookChannels();
  const next = channels.filter((c) => c.id !== id);
  if (next.length !== channels.length) {
    writeRawJson(JSON.stringify(next));
  }
  return next;
}
