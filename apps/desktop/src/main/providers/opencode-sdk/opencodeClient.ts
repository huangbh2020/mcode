/**
 * Lightweight native HTTP + SSE client for `opencode serve` (v2 API).
 *
 * Pure Node/Web Fetch (no Electron imports) so headless smoke tests can exercise
 * SSE parsing, error handling, and endpoint framing directly.
 */
import type {
  OpenCodeIntegration,
  OpenCodeModel,
  OpenCodeModelRef,
  OpenCodeSession,
  OpenCodeV2Event,
} from "./opencodeProtocolTypes.js";

export class OpenCodeHttpError extends Error {
  constructor(
    readonly status: number,
    readonly detail: string,
    path: string,
  ) {
    super(`OpenCode HTTP ${status} on ${path}: ${detail || "(empty body)"}`);
    this.name = "OpenCodeHttpError";
  }
}

/**
 * v2 endpoints may wrap payloads in `{ location?, data }` envelopes. Unwrap
 * defensively; bare payloads pass through untouched.
 */
export function unwrapV2Envelope<T>(body: unknown): T | undefined {
  if (body == null || typeof body !== "object") return undefined;
  const record = body as { data?: unknown };
  if ("data" in record) {
    return (record.data ?? undefined) as T | undefined;
  }
  return body as T;
}

/**
 * Parse an SSE `ReadableStream<Uint8Array>` into parsed JSON event objects.
 * Normalizes CRLF/CR line endings, joins multi-line `data:` fields, skips
 * empty/keepalive frames, and aborts cleanly when `signal` triggers.
 */
export async function* parseOpenCodeSse(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<OpenCodeV2Event> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  if (signal) {
    if (signal.aborted) {
      onAbort();
      reader.releaseLock();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  }

  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      buffer = buffer.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      const frames = buffer.split("\n\n");
      buffer = frames.pop() ?? "";
      for (const frame of frames) {
        const parsed = parseSseFrame(frame);
        if (parsed) yield parsed;
      }
    }
    const tail = (buffer + decoder.decode()).replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
    if (tail) {
      const parsed = parseSseFrame(tail);
      if (parsed) yield parsed;
    }
  } finally {
    if (signal) signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}

function parseSseFrame(frame: string): OpenCodeV2Event | null {
  const dataLines: string[] = [];
  for (const line of frame.split("\n")) {
    if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).replace(/^ /, ""));
    }
  }
  if (dataLines.length === 0) return null;
  const raw = dataLines.join("\n").trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && "type" in parsed) {
      return parsed as OpenCodeV2Event;
    }
  } catch {
    /* ignore malformed keepalive or non-JSON frame */
  }
  return null;
}

export interface OpenCodeClientOptions {
  baseUrl: string;
  authHeader: string;
  fetchImpl?: typeof fetch;
}

export interface OpenCodeClient {
  fetchRaw(path: string, init?: RequestInit): Promise<Response>;
  subscribeEvents(signal?: AbortSignal): Promise<AsyncGenerator<OpenCodeV2Event>>;
  getSession(sessionID: string): Promise<OpenCodeSession | undefined>;
  createSession(input: {
    model?: OpenCodeModelRef;
    location: { directory: string };
  }): Promise<OpenCodeSession | undefined>;
  interruptSession(sessionID: string): Promise<void>;
  switchSessionModel(sessionID: string, model: OpenCodeModelRef): Promise<void>;
  promptSession(sessionID: string, body: Record<string, unknown>): Promise<void>;
  listModels(directory?: string): Promise<OpenCodeModel[]>;
  listIntegrations(): Promise<OpenCodeIntegration[]>;
  connectIntegrationKey(integrationID: string, key: string, label?: string): Promise<void>;
  removeCredential(credentialID: string): Promise<void>;
}

/** Build a direct HTTP/SSE client bound to a running `opencode serve` instance. */
export function createOpenCodeClient(options: OpenCodeClientOptions): OpenCodeClient {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const doFetch = options.fetchImpl ?? globalThis.fetch;

  const fetchRaw = async (path: string, init?: RequestInit): Promise<Response> => {
    const hasBody = init?.body !== undefined;
    const headers: Record<string, string> = {
      Authorization: options.authHeader,
      ...(hasBody ? { "Content-Type": "application/json" } : {}),
    };
    if (init?.headers) {
      const incoming = new Headers(init.headers);
      incoming.forEach((value, key) => {
        headers[key] = value;
      });
    }
    const res = await doFetch(`${baseUrl}${path}`, { ...init, headers });
    const ct = res.headers.get("content-type")?.toLowerCase() ?? "";
    if (ct.includes("text/html")) {
      throw new Error(
        `Request to ${path} returned text/html (endpoint unsupported by this OpenCode CLI version)`,
      );
    }
    return res;
  };

  const fetchJson = async <T>(path: string, init?: RequestInit): Promise<T> => {
    const res = await fetchRaw(path, init);
    if (!res.ok) {
      const detail = (await res.text().catch(() => "")).slice(0, 200);
      throw new OpenCodeHttpError(res.status, detail, path);
    }
    if (res.status === 204 || res.headers.get("content-length") === "0") {
      return undefined as T;
    }
    const text = await res.text();
    if (!text) return undefined as T;
    return JSON.parse(text) as T;
  };

  return {
    fetchRaw,

    async subscribeEvents(signal?: AbortSignal): Promise<AsyncGenerator<OpenCodeV2Event>> {
      const res = await fetchRaw("/api/event", {
        method: "GET",
        headers: { Accept: "text/event-stream" },
        signal,
      });
      if (!res.ok) {
        const detail = (await res.text().catch(() => "")).slice(0, 200);
        throw new OpenCodeHttpError(res.status, detail, "/api/event");
      }
      if (!res.body) {
        throw new Error("OpenCode SSE response had no body");
      }
      return parseOpenCodeSse(res.body, signal);
    },

    async getSession(sessionID: string): Promise<OpenCodeSession | undefined> {
      const body = await fetchJson<unknown>(`/api/session/${encodeURIComponent(sessionID)}`);
      return unwrapV2Envelope<OpenCodeSession>(body);
    },

    async createSession(input): Promise<OpenCodeSession | undefined> {
      const body = await fetchJson<unknown>("/api/session", {
        method: "POST",
        body: JSON.stringify(input),
      });
      return unwrapV2Envelope<OpenCodeSession>(body);
    },

    async interruptSession(sessionID: string): Promise<void> {
      await fetchJson<unknown>(`/api/session/${encodeURIComponent(sessionID)}/interrupt`, {
        method: "POST",
        body: JSON.stringify({}),
      });
    },

    async switchSessionModel(sessionID: string, model: OpenCodeModelRef): Promise<void> {
      await fetchJson<unknown>(`/api/session/${encodeURIComponent(sessionID)}/model`, {
        method: "POST",
        body: JSON.stringify({ model }),
      });
    },

    async promptSession(sessionID: string, body: Record<string, unknown>): Promise<void> {
      await fetchJson<unknown>(`/api/session/${encodeURIComponent(sessionID)}/prompt`, {
        method: "POST",
        body: JSON.stringify(body),
      });
    },

    async listModels(directory?: string): Promise<OpenCodeModel[]> {
      const query = directory ? `?location[directory]=${encodeURIComponent(directory)}` : "";
      const body = await fetchJson<unknown>(`/api/model${query}`);
      return unwrapV2Envelope<OpenCodeModel[]>(body) ?? [];
    },

    async listIntegrations(): Promise<OpenCodeIntegration[]> {
      const body = await fetchJson<unknown>("/api/integration");
      return unwrapV2Envelope<OpenCodeIntegration[]>(body) ?? [];
    },

    async connectIntegrationKey(integrationID: string, key: string, label?: string): Promise<void> {
      await fetchJson<unknown>(
        `/api/integration/${encodeURIComponent(integrationID)}/connect/key`,
        {
          method: "POST",
          body: JSON.stringify({ key, ...(label ? { label } : {}) }),
        },
      );
    },

    async removeCredential(credentialID: string): Promise<void> {
      await fetchJson<unknown>(`/api/credential/${encodeURIComponent(credentialID)}`, {
        method: "DELETE",
      });
    },
  };
}
