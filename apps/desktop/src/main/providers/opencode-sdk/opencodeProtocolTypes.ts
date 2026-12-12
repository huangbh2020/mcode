/**
 * Local structural types for OpenCode (v2) HTTP/SSE payloads.
 *
 * Replaces `@opencode-ai/sdk/v2/types` so Mcode tracks the user's installed
 * `opencode` CLI directly without being pinned to a lagging npm SDK version.
 */

export interface OpenCodeModelRef {
  id: string;
  providerID: string;
  variant?: string;
}

export interface OpenCodeModelVariant {
  id: string;
  [key: string]: unknown;
}

export interface OpenCodeModel {
  id: string;
  providerID: string;
  name?: string;
  variants?: OpenCodeModelVariant[];
  limit?: {
    context?: number;
    output?: number;
  };
  settings?: {
    apiKey?: unknown;
    [key: string]: unknown;
  };
  free?: boolean;
  [key: string]: unknown;
}

export interface OpenCodeIntegration {
  id: string;
  name: string;
  methods?: Array<{ type?: string; [key: string]: unknown }>;
  connections?: Array<{ id?: string; [key: string]: unknown }>;
  [key: string]: unknown;
}

export interface OpenCodeSession {
  id: string;
  parentID?: string;
  model?: OpenCodeModelRef;
  [key: string]: unknown;
}

export interface OpenCodeV2Event {
  id?: string;
  type: string;
  data?: Record<string, unknown>;
  properties?: Record<string, unknown>;
}
