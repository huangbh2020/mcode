/**
 * Plugin Platform v2 — Versioned Host API dispatcher (`pluginApi: 1`, §6.1–§6.4).
 *
 * Every call passes four strict gates:
 *  1. Method exists in the `pluginApi: 1` table
 *  2. Caller `surface` (`panel` | `editor` | `worker`) is permitted for the method
 *  3. Plugin holds the required approved `capability`
 *  4. Params pass `zod.strict()` (unknown keys → `invalid_params`)
 *
 * Pure dependency-injected `dispatchHostApiCall` is exported so headless smoke
 * tests can exhaustively assert the full gating matrix without Electron.
 */
import { z } from "zod";
import {
  PLUGIN_APP_API_VERSION,
  PLUGIN_APP_LIMITS,
  type PluginAppCapability,
  type PluginAppPanelPlacement,
  type PluginAppSurface,
  type PluginHostCallResult,
  type PluginHostErrorCode,
} from "@contracts/pluginApp";
import {
  getResolvedPluginApp,
  pluginStorageDelete,
  pluginStorageGet,
  pluginStorageSet,
  readPluginSettingsValues,
  writePluginSettingsValues,
} from "../store.js";
import {
  ackPluginEditorFlush,
  applyPluginEditorEdit,
  getDocumentSnapshotForGuest,
} from "../editorSessions.js";
import { callPluginWorker, postPluginWorker } from "../workerManager.js";
import { broadcastPluginHostEvent } from "./events.js";

export type HostCallSurface = PluginAppSurface | "worker";

export interface HostCallContext {
  pluginKey: string;
  surface: HostCallSurface;
  targetId: string;
  placement?: PluginAppPanelPlacement;
  editorSessionId?: string;
  userGesture?: boolean;
}

export interface HostApiDeps {
  appVersion: string;
  getLocale: () => "zh" | "en";
  getColorScheme: () => "light" | "dark";
  listProjects: () => Array<{ id: string; name: string; path: string; branch?: string }>;
  listSessions: () => Array<{
    id: string;
    projectId: string;
    title: string;
    providerId: string;
    status: "idle" | "running";
  }>;
  sendTerminalText: (terminalId: string, text: string) => boolean;
  openExternalUrl: (url: string, pluginKey: string) => Promise<{ ok: boolean; error?: string }>;
  aiComplete?: (input: {
    pluginKey: string;
    system?: string;
    prompt: string;
    maxTokens: number;
    purpose?: string;
  }) => Promise<
    | { ok: true; text: string; model: string; usage?: { inputTokens?: number; outputTokens?: number } }
    | { ok: false; error: string }
  >;
  callWorker?: (pluginKey: string, method: string, params: unknown) => Promise<PluginHostCallResult>;
  postWorker?: (pluginKey: string, event: string, payload: unknown) => Promise<PluginHostCallResult>;
  listWebhookChannels?: () => Array<{ id: string; name: string; kind: string }>;
  sendWebhook?: (input: {
    pluginKey: string;
    pluginName: string;
    channelIds?: string[];
    title: string;
    markdown: string;
  }) => Promise<{
    sent: number;
    failed: number;
    results: Array<{ channelId: string; channelName: string; ok: boolean; error?: string }>;
  }>;
}

interface MethodDef {
  surfaces: readonly HostCallSurface[];
  capability: PluginAppCapability | null;
  paramsSchema: z.ZodTypeAny;
  run: (
    ctx: HostCallContext,
    params: unknown,
    deps: HostApiDeps,
  ) => Promise<PluginHostCallResult> | PluginHostCallResult;
}

function fail(
  code: PluginHostErrorCode,
  message: string,
  extra?: { retryAfterMs?: number; details?: unknown },
): PluginHostCallResult {
  return { ok: false, error: { code, message, ...extra } };
}

function ok(data: unknown): PluginHostCallResult {
  return { ok: true, data };
}

/* ── Strict parameter schemas ── */

const EmptyParamsSchema = z.object({}).strict();

const TerminalSendTextParamsSchema = z
  .object({
    terminalId: z.string().min(1),
    text: z.string().min(1).max(64 * 1024),
  })
  .strict();

const StorageGetParamsSchema = z
  .object({
    key: z.string().min(1).max(256),
  })
  .strict();

const StorageSetParamsSchema = z
  .object({
    key: z.string().min(1).max(256),
    value: z.unknown(),
  })
  .strict();

const StorageDeleteParamsSchema = z
  .object({
    key: z.string().min(1).max(256),
  })
  .strict();

const SettingsGetParamsSchema = z
  .object({
    key: z.string().min(1).optional(),
  })
  .strict();

const SettingsSetParamsSchema = z
  .object({
    values: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
  })
  .strict();

const ShellOpenExternalParamsSchema = z
  .object({
    url: z.string().url(),
  })
  .strict();

const EditorGetDocumentParamsSchema = z
  .object({
    sessionId: z.string().min(1).optional(),
  })
  .strict();

const EditorApplyEditParamsSchema = z
  .object({
    sessionId: z.string().min(1).optional(),
    baseVersion: z.number().int().min(1),
    content: z.string(),
  })
  .strict();

const EditorFlushAckParamsSchema = z
  .object({
    sessionId: z.string().min(1).optional(),
  })
  .strict();

const PluginWorkerRequestParamsSchema = z
  .object({
    method: z.string().min(1),
    params: z.unknown().optional(),
  })
  .strict();

const PluginWorkerPostParamsSchema = z
  .object({
    event: z.string().min(1),
    payload: z.unknown().optional(),
  })
  .strict();

const AiCompleteParamsSchema = z
  .object({
    system: z.string().optional(),
    prompt: z.string().min(1),
    maxTokens: z.number().int().min(1).max(PLUGIN_APP_LIMITS.maxAiCompleteTokens).optional(),
    purpose: z.string().min(1).max(64).optional(),
  })
  .strict();

const NotificationsSendWebhookParamsSchema = z
  .object({
    channelId: z.string().trim().min(1).max(120).optional(),
    channelIds: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
    title: z.string().trim().min(1),
    markdown: z.string().trim().min(1),
  })
  .strict();

const AI_RATE_WINDOW_MS = 60_000;
const aiCallTimestamps = new Map<string, number[]>();
const webhookCallTimestamps = new Map<string, number[]>();

function checkWebhookRateLimit(pluginKey: string): { allowed: true } | { allowed: false; retryAfterMs: number } {
  const now = Date.now();
  const list = (webhookCallTimestamps.get(pluginKey) ?? []).filter((ts) => now - ts < AI_RATE_WINDOW_MS);
  if (list.length >= PLUGIN_APP_LIMITS.webhookSendRateLimitPerMin) {
    webhookCallTimestamps.set(pluginKey, list);
    const oldest = list[0] ?? now;
    return { allowed: false, retryAfterMs: Math.max(1000, AI_RATE_WINDOW_MS - (now - oldest)) };
  }
  list.push(now);
  webhookCallTimestamps.set(pluginKey, list);
  return { allowed: true };
}

function checkAiRateLimit(pluginKey: string): { allowed: true } | { allowed: false; retryAfterMs: number } {
  const now = Date.now();
  const list = (aiCallTimestamps.get(pluginKey) ?? []).filter((ts) => now - ts < AI_RATE_WINDOW_MS);
  if (list.length >= PLUGIN_APP_LIMITS.aiCompleteRateLimitPerMin) {
    aiCallTimestamps.set(pluginKey, list);
    const oldest = list[0] ?? now;
    return { allowed: false, retryAfterMs: Math.max(1000, AI_RATE_WINDOW_MS - (now - oldest)) };
  }
  list.push(now);
  aiCallTimestamps.set(pluginKey, list);
  return { allowed: true };
}

/* ── Method table (pluginApi 1) ── */

const METHOD_TABLE: Record<string, MethodDef> = {
  "app.readContext": {
    surfaces: ["panel", "editor", "worker"],
    capability: null,
    paramsSchema: EmptyParamsSchema,
    run: (ctx, _params, deps) =>
      ok({
        appVersion: deps.appVersion,
        pluginApi: PLUGIN_APP_API_VERSION,
        locale: deps.getLocale(),
        colorScheme: deps.getColorScheme(),
        ...(ctx.surface === "panel" ? { placement: ctx.placement ?? "sidebar" } : {}),
      }),
  },

  "project.list": {
    surfaces: ["panel", "worker"],
    capability: "workspace:read",
    paramsSchema: EmptyParamsSchema,
    run: (_ctx, _params, deps) => ok({ projects: deps.listProjects() }),
  },

  "session.list": {
    surfaces: ["panel", "worker"],
    capability: "session:read",
    paramsSchema: EmptyParamsSchema,
    run: (_ctx, _params, deps) => ok({ sessions: deps.listSessions() }),
  },

  "terminal.sendText": {
    surfaces: ["panel", "worker"],
    capability: "terminal:send",
    paramsSchema: TerminalSendTextParamsSchema,
    run: (_ctx, raw, deps) => {
      const p = raw as z.infer<typeof TerminalSendTextParamsSchema>;
      const sent = deps.sendTerminalText(p.terminalId, p.text);
      return sent
        ? ok({ sent: true })
        : fail("action_failed", `Terminal "${p.terminalId}" not found or exited`);
    },
  },

  "storage.get": {
    surfaces: ["panel", "editor", "worker"],
    capability: "storage:own",
    paramsSchema: StorageGetParamsSchema,
    run: (ctx, raw) => {
      const p = raw as z.infer<typeof StorageGetParamsSchema>;
      return ok({ value: pluginStorageGet(ctx.pluginKey, p.key) });
    },
  },

  "storage.set": {
    surfaces: ["panel", "editor", "worker"],
    capability: "storage:own",
    paramsSchema: StorageSetParamsSchema,
    run: (ctx, raw) => {
      const p = raw as z.infer<typeof StorageSetParamsSchema>;
      const res = pluginStorageSet(ctx.pluginKey, p.key, p.value);
      if (!res.ok) return fail(res.code, res.message);
      broadcastPluginHostEvent(
        "storage.changed",
        { key: p.key, value: p.value },
        { pluginKey: ctx.pluginKey },
      );
      return ok({ saved: true });
    },
  },

  "storage.delete": {
    surfaces: ["panel", "editor", "worker"],
    capability: "storage:own",
    paramsSchema: StorageDeleteParamsSchema,
    run: (ctx, raw) => {
      const p = raw as z.infer<typeof StorageDeleteParamsSchema>;
      pluginStorageDelete(ctx.pluginKey, p.key);
      broadcastPluginHostEvent(
        "storage.changed",
        { key: p.key, deleted: true },
        { pluginKey: ctx.pluginKey },
      );
      return ok({ deleted: true });
    },
  },

  "settings.get": {
    surfaces: ["panel", "editor", "worker"],
    capability: "settings:own",
    paramsSchema: SettingsGetParamsSchema,
    run: (ctx, raw) => {
      const p = raw as z.infer<typeof SettingsGetParamsSchema>;
      const resolved = getResolvedPluginApp(ctx.pluginKey);
      const schema = resolved?.manifest?.settings ?? [];
      const values = readPluginSettingsValues(ctx.pluginKey, schema);
      if (p.key) {
        return ok({ value: Object.prototype.hasOwnProperty.call(values, p.key) ? values[p.key] : null });
      }
      return ok({ values });
    },
  },

  "settings.set": {
    surfaces: ["panel", "editor", "worker"],
    capability: "settings:own",
    paramsSchema: SettingsSetParamsSchema,
    run: (ctx, raw) => {
      const p = raw as z.infer<typeof SettingsSetParamsSchema>;
      const resolved = getResolvedPluginApp(ctx.pluginKey);
      const schema = resolved?.manifest?.settings ?? [];
      const res = writePluginSettingsValues(ctx.pluginKey, schema, p.values);
      if (!res.ok) return fail("invalid_params", res.error);
      return ok({ values: res.values });
    },
  },

  "shell.openExternal": {
    surfaces: ["panel", "editor"],
    capability: "shell:openExternal",
    paramsSchema: ShellOpenExternalParamsSchema,
    run: async (ctx, raw, deps) => {
      if (!ctx.userGesture) {
        return fail("not_permitted", "shell.openExternal requires an active user gesture");
      }
      const p = raw as z.infer<typeof ShellOpenExternalParamsSchema>;
      if (!/^https?:\/\//i.test(p.url)) {
        return fail("invalid_params", "Only http:// and https:// URLs are allowed");
      }
      const res = await deps.openExternalUrl(p.url, ctx.pluginKey);
      if (!res.ok) return fail("not_permitted", res.error ?? "External URL declined");
      return ok({ opened: true });
    },
  },

  "editor.getDocument": {
    surfaces: ["editor"],
    capability: "ui:editor",
    paramsSchema: EditorGetDocumentParamsSchema,
    run: (ctx, raw) => {
      const p = raw as z.infer<typeof EditorGetDocumentParamsSchema>;
      const sid = p.sessionId ?? ctx.editorSessionId;
      if (!sid) return fail("invalid_params", "No active editor session");
      const snap = getDocumentSnapshotForGuest(sid);
      if (!snap) return fail("invalid_params", "Editor session not found");
      return ok(snap);
    },
  },

  "editor.applyEdit": {
    surfaces: ["editor"],
    capability: "ui:editor",
    paramsSchema: EditorApplyEditParamsSchema,
    run: (ctx, raw) => {
      const p = raw as z.infer<typeof EditorApplyEditParamsSchema>;
      const sid = p.sessionId ?? ctx.editorSessionId;
      if (!sid) return fail("invalid_params", "No active editor session");
      const res = applyPluginEditorEdit(sid, p.baseVersion, p.content);
      if (!res.ok) return fail(res.code, res.message, { details: res.details });
      return ok({ version: res.version, dirty: res.dirty });
    },
  },

  "editor.flushAck": {
    surfaces: ["editor"],
    capability: "ui:editor",
    paramsSchema: EditorFlushAckParamsSchema,
    run: (ctx, raw) => {
      const p = raw as z.infer<typeof EditorFlushAckParamsSchema>;
      const sid = p.sessionId ?? ctx.editorSessionId;
      if (!sid) return fail("invalid_params", "No active editor session");
      ackPluginEditorFlush(sid);
      return ok({ acked: true });
    },
  },

  "plugin.request": {
    surfaces: ["panel", "editor"],
    capability: null,
    paramsSchema: PluginWorkerRequestParamsSchema,
    run: async (ctx, raw, deps) => {
      const p = raw as z.infer<typeof PluginWorkerRequestParamsSchema>;
      const resolved = getResolvedPluginApp(ctx.pluginKey);
      if (!resolved || resolved.manifest?.execution !== "trusted-worker") {
        return fail("not_permitted", "plugin.request requires execution: trusted-worker");
      }
      const fn = deps.callWorker ?? callPluginWorker;
      return await fn(ctx.pluginKey, p.method, p.params);
    },
  },

  "plugin.post": {
    surfaces: ["panel", "editor"],
    capability: null,
    paramsSchema: PluginWorkerPostParamsSchema,
    run: async (ctx, raw, deps) => {
      const p = raw as z.infer<typeof PluginWorkerPostParamsSchema>;
      const resolved = getResolvedPluginApp(ctx.pluginKey);
      if (!resolved || resolved.manifest?.execution !== "trusted-worker") {
        return fail("not_permitted", "plugin.post requires execution: trusted-worker");
      }
      const fn = deps.postWorker ?? postPluginWorker;
      return await fn(ctx.pluginKey, p.event, p.payload);
    },
  },

  "ai.complete": {
    surfaces: ["panel", "editor", "worker"],
    capability: "ai:complete",
    paramsSchema: AiCompleteParamsSchema,
    run: async (ctx, raw, deps) => {
      // Explicit user-gesture requirement applies to interactive UI frames (HOST_SPEC §5.2).
      if ((ctx.surface === "panel" || ctx.surface === "editor") && !ctx.userGesture) {
        return fail("not_permitted", "ai.complete requires an active user gesture");
      }
      const p = raw as z.infer<typeof AiCompleteParamsSchema>;
      const totalBytes =
        Buffer.byteLength(p.prompt, "utf8") + Buffer.byteLength(p.system ?? "", "utf8");
      if (totalBytes > PLUGIN_APP_LIMITS.maxAiCompletePromptBytes) {
        return fail(
          "too_large",
          `ai.complete prompt exceeds ${PLUGIN_APP_LIMITS.maxAiCompletePromptBytes} bytes`,
        );
      }
      const limit = checkAiRateLimit(ctx.pluginKey);
      if (!limit.allowed) {
        return fail("rate_limited", "Too many ai.complete requests (max 20/min)", {
          retryAfterMs: limit.retryAfterMs,
        });
      }
      if (!deps.aiComplete) {
        return fail("action_failed", "ai.complete is not available on this host");
      }
      const res = await deps.aiComplete({
        pluginKey: ctx.pluginKey,
        system: p.system,
        prompt: p.prompt,
        maxTokens: Math.min(p.maxTokens ?? 1024, PLUGIN_APP_LIMITS.maxAiCompleteTokens),
        purpose: p.purpose,
      });
      if (!res.ok) {
        return fail("action_failed", res.error);
      }
      return ok({
        text: res.text,
        model: res.model,
        ...(res.usage ? { usage: res.usage } : {}),
      });
    },
  },

  "notifications.listWebhooks": {
    surfaces: ["panel", "editor", "worker"],
    capability: "notifications:webhook",
    paramsSchema: EmptyParamsSchema,
    run: (_ctx, _params, deps) => {
      if (!deps.listWebhookChannels) {
        return ok({ channels: [] });
      }
      return ok({ channels: deps.listWebhookChannels() });
    },
  },

  "notifications.sendWebhook": {
    surfaces: ["panel", "editor", "worker"],
    capability: "notifications:webhook",
    paramsSchema: NotificationsSendWebhookParamsSchema,
    run: async (ctx, raw, deps) => {
      if ((ctx.surface === "panel" || ctx.surface === "editor") && !ctx.userGesture) {
        return fail("not_permitted", "notifications.sendWebhook requires an active user gesture");
      }
      const p = raw as z.infer<typeof NotificationsSendWebhookParamsSchema>;
      if (Buffer.byteLength(p.title, "utf8") > PLUGIN_APP_LIMITS.maxWebhookTitleBytes) {
        return fail(
          "too_large",
          `notifications.sendWebhook title exceeds ${PLUGIN_APP_LIMITS.maxWebhookTitleBytes} bytes`,
        );
      }
      if (Buffer.byteLength(p.markdown, "utf8") > PLUGIN_APP_LIMITS.maxWebhookBodyBytes) {
        return fail(
          "too_large",
          `notifications.sendWebhook markdown exceeds ${PLUGIN_APP_LIMITS.maxWebhookBodyBytes} bytes`,
        );
      }
      const limit = checkWebhookRateLimit(ctx.pluginKey);
      if (!limit.allowed) {
        return fail(
          "rate_limited",
          `Too many notifications.sendWebhook requests (max ${PLUGIN_APP_LIMITS.webhookSendRateLimitPerMin}/min)`,
          { retryAfterMs: limit.retryAfterMs },
        );
      }
      if (!deps.sendWebhook) {
        return fail("action_failed", "notifications.sendWebhook is not available on this host");
      }
      const resolved = getResolvedPluginApp(ctx.pluginKey);
      const rawName = resolved?.manifest?.displayName;
      const pluginName =
        typeof rawName === "string"
          ? rawName
          : rawName
            ? rawName.zh || rawName.en
            : ctx.pluginKey;
      const ids: string[] = [];
      if (p.channelId) ids.push(p.channelId);
      if (p.channelIds) ids.push(...p.channelIds);
      const res = await deps.sendWebhook({
        pluginKey: ctx.pluginKey,
        pluginName,
        channelIds: ids.length > 0 ? Array.from(new Set(ids)) : undefined,
        title: p.title,
        markdown: p.markdown,
      });
      if (res.results.length === 0) {
        return fail("action_failed", "No enabled matching webhook channels configured on host");
      }
      return ok(res);
    },
  },
};

export function hasHostApiMethod(method: string): boolean {
  return Object.prototype.hasOwnProperty.call(METHOD_TABLE, method);
}

/** Main entry point for every plugin Host API call (panel, editor, or worker). */
export async function dispatchHostApiCall(
  ctx: HostCallContext,
  method: string,
  params: unknown,
  deps: HostApiDeps,
): Promise<PluginHostCallResult> {
  const def = METHOD_TABLE[method];
  if (!def) {
    return fail("invalid_params", `Unknown host API method "${method}"`);
  }

  // Gate 1: surface
  if (!def.surfaces.includes(ctx.surface)) {
    return fail(
      "not_permitted",
      `Method "${method}" is not available on surface "${ctx.surface}"`,
    );
  }

  // Gate 2: plugin enabled + approved + capability
  const resolved = getResolvedPluginApp(ctx.pluginKey);
  if (!resolved || !resolved.manifest || !resolved.info.enabled || !resolved.info.approved) {
    return fail("not_permitted", `Plugin "${ctx.pluginKey}" is not enabled or approved`);
  }
  if (def.capability && !resolved.info.capabilities.includes(def.capability)) {
    return fail(
      "not_permitted",
      `Plugin "${ctx.pluginKey}" lacks capability "${def.capability}"`,
    );
  }

  // Gate 3: strict parameter validation
  const normalizedParams = params === undefined || params === null ? {} : params;
  const parsed = def.paramsSchema.safeParse(normalizedParams);
  if (!parsed.success) {
    return fail(
      "invalid_params",
      parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; "),
    );
  }

  // Gate 4: execute
  try {
    return await def.run(ctx, parsed.data, deps);
  } catch (err) {
    return fail("action_failed", err instanceof Error ? err.message : String(err));
  }
}
