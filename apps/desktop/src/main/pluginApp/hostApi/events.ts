/**
 * Plugin Platform v2 — Bound frame registry & Host API event broadcaster (§6.3).
 *
 * Tracks every active guest `<webview>` by its `webContents.id` → `{ pluginKey,
 * surface, targetId, placement, editorSessionId }`. When the host emits
 * `theme.changed`, `session.status.changed`, `project.changed`,
 * `storage.changed`, `worker.event`, or `editor.*`, this module filters by
 * capability and forwards only to authorized guest frames.
 */
import type {
  PluginAppCapability,
  PluginAppPanelPlacement,
  PluginAppSurface,
} from "@contracts/pluginApp";
import { getResolvedPluginApp } from "../store.js";

export interface GuestSenderLike {
  id: number;
  isDestroyed(): boolean;
  send(channel: string, payload: unknown): void;
}

export interface BoundPluginFrame {
  webContentsId: number;
  pluginKey: string;
  surface: PluginAppSurface;
  targetId: string;
  placement?: PluginAppPanelPlacement;
  editorSessionId?: string;
  sender: GuestSenderLike;
}

const framesByWcId = new Map<number, BoundPluginFrame>();

const EVENT_REQUIRED_CAPABILITY: Record<string, PluginAppCapability | null> = {
  "theme.changed": null,
  "session.status.changed": "session:read",
  "project.changed": "workspace:read",
  "storage.changed": "storage:own",
  "worker.event": null,
  "editor.document.changed": "ui:editor",
  "editor.flush": "ui:editor",
};

export function registerBoundPluginFrame(frame: BoundPluginFrame): void {
  framesByWcId.set(frame.webContentsId, frame);
}

export function unregisterBoundPluginFrame(webContentsId: number): void {
  framesByWcId.delete(webContentsId);
}

export function getBoundPluginFrame(webContentsId: number): BoundPluginFrame | null {
  return framesByWcId.get(webContentsId) ?? null;
}

export function sendEventToFrame(
  webContentsId: number,
  event: string,
  payload: unknown,
): void {
  const frame = framesByWcId.get(webContentsId);
  if (!frame) return;
  if (frame.sender.isDestroyed()) {
    framesByWcId.delete(webContentsId);
    return;
  }
  frame.sender.send("pluginHost:event", { event, payload });
}

/** Broadcast an event to all authorized frames (optionally scoped to one pluginKey). */
export function broadcastPluginHostEvent(
  event: string,
  payload: unknown,
  opts: { pluginKey?: string } = {},
): void {
  if (framesByWcId.size === 0) return;
  const reqCap = EVENT_REQUIRED_CAPABILITY[event] ?? null;

  for (const [wcId, frame] of framesByWcId.entries()) {
    if (frame.sender.isDestroyed()) {
      framesByWcId.delete(wcId);
      continue;
    }
    if (opts.pluginKey && frame.pluginKey !== opts.pluginKey) continue;

    const resolved = getResolvedPluginApp(frame.pluginKey);
    if (!resolved || !resolved.info.enabled || !resolved.info.approved) continue;
    if (reqCap && !resolved.info.capabilities.includes(reqCap)) continue;

    frame.sender.send("pluginHost:event", { event, payload });
  }
}
