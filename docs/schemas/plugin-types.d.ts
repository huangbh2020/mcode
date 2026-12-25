/**
 * Mcode Plugin Platform v2 — Public Host API Type Definitions (`pluginApi: 1`).
 *
 * Reference this file via `/// <reference path="..." />` or import from
 * `@mcode/plugin-types` when published.
 */
declare module "@mcode/plugin-types" {
  export interface PluginRequests {
    [method: string]: { params?: unknown; result: unknown };
  }

  export interface PluginPanelEvents {
    [event: string]: unknown;
  }

  export type PluginHostErrorCode =
    | "invalid_params"
    | "not_permitted"
    | "cancelled"
    | "rate_limited"
    | "too_large"
    | "conflict"
    | "action_failed";

  export interface Disposable {
    dispose(): void;
  }

  export interface AppContext {
    appVersion: string;
    pluginApi: { major: number; minor: number };
    locale: "zh" | "en";
    colorScheme: "light" | "dark";
    placement?: "sidebar" | "mainTab";
  }

  export interface ProjectSummary {
    id: string;
    name: string;
    path: string;
    branch?: string;
  }

  export interface SessionSummary {
    id: string;
    projectId: string;
    title: string;
    providerId: string;
    status: "idle" | "running";
  }

  export interface EditorSessionOptions<T = string> {
    decode?: (raw: string, contentKind: "text" | "bytes") => T;
    encode?: (value: T, contentKind: "text" | "bytes") => string;
    merge?: (base: T, local: T, external: T) => T;
    debounceMs?: number;
    onExternalChange?: (value: T, version: number) => void;
  }

  export interface EditorSessionHandle<T = string> {
    open(): Promise<{
      value: T;
      version: number;
      contentKind: "text" | "bytes";
      readOnly: boolean;
    }>;
    edit(value: T): void;
    flush(): Promise<void>;
    dispose(): void;
  }

  export interface McodeFrameBridge {
    readonly api: { readonly major: number; readonly minor: number };
    readonly host: {
      call<T = unknown>(
        method: string,
        params?: Record<string, unknown>,
        options?: { signal?: AbortSignal },
      ): Promise<T>;
      has(method: string): boolean;
    };
    on(event: "theme.changed", handler: (p: { colorScheme: "light" | "dark" }) => void): Disposable;
    on(
      event: "session.status.changed",
      handler: (p: { sessionId: string; status: "idle" | "running" }) => void,
    ): Disposable;
    on(event: "project.changed", handler: (p: { projects: ProjectSummary[] }) => void): Disposable;
    on(
      event: "worker.event",
      handler: (p: { event: string; payload: unknown }) => void,
    ): Disposable;
    on(event: string, handler: (payload: unknown) => void): Disposable;
    readonly plugin: {
      request<K extends keyof PluginRequests & string>(
        method: K,
        params?: PluginRequests[K]["params"],
      ): Promise<PluginRequests[K]["result"]>;
      request<T = unknown>(method: string, params?: unknown): Promise<T>;
      post(event: string, payload?: unknown): Promise<void>;
    };
    readonly storage: {
      get<T = unknown>(key: string): Promise<T | null>;
      set(key: string, value: unknown): Promise<void>;
      delete(key: string): Promise<void>;
      watch(
        handler: (change: { key: string; value?: unknown; deleted?: boolean }) => void,
      ): Disposable;
    };
    readonly settings: {
      get<T = Record<string, string | number | boolean>>(key?: string): Promise<T>;
      set(values: Record<string, string | number | boolean>): Promise<Record<string, string | number | boolean>>;
    };
    readonly editor: {
      session<T = string>(opts?: EditorSessionOptions<T>): EditorSessionHandle<T>;
    };
    readonly log: {
      info(message: string): void;
      warn(message: string): void;
      error(message: string): void;
    };
  }

  export interface MentionCandidate {
    id: string;
    label: string;
    detail?: string;
    group?: string;
    icon?: string;
    badge?: { text: string; tone?: "neutral" | "info" | "success" | "warning" | "danger" };
  }

  export interface MentionResolveResult {
    contextText: string;
    summary?: string;
    suggestedTools?: string[];
    truncated?: boolean;
  }

  export interface MentionProvider {
    search(query: string, opts: { signal?: AbortSignal; limit: number }): Promise<MentionCandidate[]>;
    resolve(id: string, opts: { signal?: AbortSignal }): Promise<MentionResolveResult>;
  }

  export interface PluginToolDefinition {
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
    riskLevel: "readonly" | "write";
    activation?: "always" | "on-mention";
  }

  export interface PluginToolResult {
    content: string;
    isError?: boolean;
  }

  export interface AiCompleteParams {
    system?: string;
    prompt: string;
    maxTokens?: number;
    purpose?: string;
  }

  export interface AiCompleteResult {
    text: string;
    model: string;
    usage?: { inputTokens?: number; outputTokens?: number };
  }

  /** Summary of an enabled host webhook channel (pluginApi 1.2, `notifications:webhook`). */
  export interface HostWebhookChannelSummary {
    id: string;
    name: string;
    kind: "dingtalk" | "feishu" | "wecom" | "generic" | string;
  }

  export interface NotificationsListWebhooksResult {
    channels: HostWebhookChannelSummary[];
  }

  export interface NotificationsSendWebhookParams {
    channelId?: string;
    channelIds?: string[];
    title: string;
    markdown: string;
  }

  export interface NotificationsSendWebhookResult {
    sent: number;
    failed: number;
    results: Array<{
      channelId: string;
      channelName: string;
      ok: boolean;
      error?: string;
    }>;
  }

  export interface McodeWorkerBridge {
    readonly panels: {
      handle(
        method: string,
        handler: (params: unknown) => unknown | Promise<unknown>,
      ): Disposable;
      on(event: string, handler: (payload: unknown) => void): Disposable;
      emit(event: string, payload?: unknown): void;
      reveal(panelId: string, opts?: { placement?: "sidebar" | "mainTab" }): Promise<void>;
    };
    readonly mentions: {
      register(mentionId: string, provider: MentionProvider): Disposable;
    };
    readonly tools: {
      register(
        def: PluginToolDefinition,
        handler: (
          args: Record<string, unknown>,
          ctx: { sessionId: string; signal: AbortSignal },
        ) => Promise<PluginToolResult>,
      ): Disposable;
    };
    readonly host: {
      call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
    };
    readonly log: {
      info(message: string): void;
      warn(message: string): void;
      error(message: string): void;
    };
    onDispose(fn: () => void | Promise<void>): void;
  }

  export type WorkerActivateFn = (bridge: McodeWorkerBridge) => void | Promise<void>;
}

declare global {
  interface Window {
    readonly mcode: import("@mcode/plugin-types").McodeFrameBridge;
  }
}

export {};
