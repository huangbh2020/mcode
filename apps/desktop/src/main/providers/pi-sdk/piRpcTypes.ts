/**
 * Local structural types for Pi CLI `--mode rpc` NDJSON protocol.
 *
 * Replaces `@earendil-works/pi-coding-agent` SDK imports so Mcode has zero
 * compile/runtime dependency on the Pi SDK package. Aligned with Pi CLI 1.5.2
 * (`dist/modes/rpc/rpc-types.d.ts` + `dist/core/extensions/types.d.ts`).
 */

export type PiThinkingLevel =
  | "off"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

export interface PiImageContent {
  type: "image";
  data: string;
  mimeType: string;
}

export interface PiContextUsage {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

export interface PiSessionStats {
  sessionFile?: string;
  sessionId?: string;
  userMessages?: number;
  assistantMessages?: number;
  toolCalls?: number;
  toolResults?: number;
  totalMessages?: number;
  tokens?: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
  cost?: number;
  contextUsage?: PiContextUsage;
}

export interface PiRpcModel {
  id: string;
  name?: string;
  provider: string;
  api?: string;
  input?: string[];
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
}

export interface PiRpcSessionState {
  model?: PiRpcModel;
  thinkingLevel?: PiThinkingLevel;
  isStreaming: boolean;
  isCompacting?: boolean;
  sessionFile?: string;
  sessionId: string;
  sessionName?: string;
  autoCompactionEnabled?: boolean;
  messageCount?: number;
  pendingMessageCount?: number;
}

export type PiAssistantMessageEvent =
  | {
      type: "text_delta";
      contentIndex: number;
      delta: string;
    }
  | {
      type: "thinking_delta";
      contentIndex: number;
      delta: string;
    }
  | {
      type: "toolcall_start";
      contentIndex: number;
      id?: string;
      toolName?: string;
    }
  | {
      type: "text_start" | "text_end" | "thinking_start" | "thinking_end" | "toolcall_delta" | "toolcall_end" | "start" | "done" | "error";
      contentIndex?: number;
      delta?: string;
      [key: string]: unknown;
    };

export type PiAgentSessionEvent =
  | {
      type: "message_start";
      message?: unknown;
    }
  | {
      type: "message_update";
      usage?: unknown;
      assistantMessageEvent?: PiAssistantMessageEvent;
    }
  | {
      type: "message_end";
      message?: {
        role?: string;
        content?: unknown;
        stopReason?: string;
        errorMessage?: string;
      };
    }
  | {
      type: "tool_execution_start";
      toolCallId: string;
      toolName: string;
      args: unknown;
      parentToolCallId?: string;
    }
  | {
      type: "tool_execution_update";
      toolCallId: string;
      toolName: string;
      args?: unknown;
      partialResult?: {
        content?: Array<{ type?: string; text?: string }>;
        details?: unknown;
      };
      parentToolCallId?: string;
    }
  | {
      type: "tool_execution_end";
      toolCallId: string;
      toolName: string;
      result: unknown;
      isError: boolean;
      durationMs?: number;
      parentToolCallId?: string;
    }
  | {
      type: "agent_start";
    }
  | {
      type: "agent_end";
      messages?: unknown[];
      willRetry?: boolean;
    }
  | {
      type: "agent_settled";
      aborted?: boolean;
    }
  | {
      type: "auto_retry_start";
      attempt?: number;
      maxAttempts?: number;
      delayMs?: number;
      errorMessage?: string;
    }
  | {
      type: "auto_retry_end";
      success?: boolean;
      finalError?: string;
    }
  | {
      type: "compaction_end";
      reason?: string;
      result?: {
        tokensBefore?: number;
        estimatedTokensAfter?: number;
      };
    }
  | {
      type: "extension_error";
      extensionPath?: string;
      event?: string;
      error?: string;
    };

export type PiRpcCommand =
  | {
      id?: string;
      type: "prompt";
      message: string;
      images?: PiImageContent[];
      streamingBehavior?: "steer" | "followUp";
    }
  | {
      id?: string;
      type: "steer";
      message: string;
      images?: PiImageContent[];
    }
  | {
      id?: string;
      type: "follow_up";
      message: string;
      images?: PiImageContent[];
    }
  | { id?: string; type: "abort" }
  | { id?: string; type: "get_state" }
  | { id?: string; type: "set_model"; provider: string; modelId: string }
  | { id?: string; type: "get_available_models" }
  | { id?: string; type: "set_thinking_level"; level: PiThinkingLevel }
  | { id?: string; type: "abort_bash" }
  | { id?: string; type: "get_session_stats" }
  | { id?: string; type: "compact"; customInstructions?: string }
  | { id?: string; type: "switch_session"; sessionPath: string }
  | { id?: string; type: "fork"; entryId: string };

export interface PiRpcResponse<T = unknown> {
  id?: string;
  type: "response";
  command: string;
  success: boolean;
  data?: T;
  error?: string;
}

export interface PiExtensionUiRequest {
  type: "extension_ui_request";
  id: string;
  method: string;
  title?: string;
  message?: string;
  notifyType?: "info" | "warning" | "error";
  options?: string[];
  [key: string]: unknown;
}
