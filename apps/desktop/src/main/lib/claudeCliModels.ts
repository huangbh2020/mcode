/**
 * Discover and resolve Claude CLI's own configured models & credentials
 * (`~/.claude/settings.json`, `~/.claude/.credentials.json`, `~/.claude.json`,
 * and inherited `process.env`) so Mcode can surface a ready-to-use `Claude CLI`
 * group without requiring users to manually duplicate their setup into
 * Mcode's `customModels` store.
 *
 * Security boundary:
 *   - `detectClaudeCliModelConfig()` returns ONLY desensitized metadata
 *     (`ClaudeCliModelConfig`) to the renderer — secrets never cross IPC.
 *   - `resolveClaudeCliTurnConfig()` runs in main immediately before a turn
 *     starts, producing either an `ApiConfig` (for third-party gateways in
 *     `~/.claude/settings.json`) or official-endpoint env/OAuth preparation.
 */
import { existsSync, readFileSync } from "node:fs";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  CLAUDE_CLI_CONFIG_ID,
  CLAUDE_CLI_DEFAULT_MODEL,
  type ApiConfig,
  type ClaudeCliModelConfig,
  type ClaudeCliModelSource,
  type ClaudeTierModels,
  type CustomModelEntry,
} from "@contracts/customModel";
import {
  CLAUDE_MANAGED_ENV_KEYS,
  MCODE_CONFIG_DIR,
  strip1MSuffix,
} from "@main/providers/claude-sdk/customEnv.js";
import { parseCustomHeaderLines } from "@main/providers/upstreamHeaders.js";
import { log } from "@main/lib/logger.js";

const CLAUDE_DIR = path.join(homedir(), ".claude");
const CLAUDE_SETTINGS_PATH = path.join(CLAUDE_DIR, "settings.json");
const CLAUDE_CREDENTIALS_PATH = path.join(CLAUDE_DIR, ".credentials.json");
const CLAUDE_JSON_PATH = path.join(homedir(), ".claude.json");
const MCODE_SETTINGS_PATH = path.join(MCODE_CONFIG_DIR, "settings.json");
const MCODE_CREDENTIALS_PATH = path.join(MCODE_CONFIG_DIR, ".credentials.json");

const MANAGED_ENV_KEY_SET: ReadonlySet<string> = new Set(CLAUDE_MANAGED_ENV_KEYS);

const OFFICIAL_ALIAS_MODELS: readonly CustomModelEntry[] = [
  { id: "sonnet", displayName: "Sonnet" },
  { id: "opus", displayName: "Opus" },
  { id: "haiku", displayName: "Haiku" },
];

const OFFICIAL_ALIAS_LABELS: Readonly<Record<string, string>> = {
  sonnet: "Sonnet",
  opus: "Opus",
  haiku: "Haiku",
};

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function readJsonSyncSafe(file: string): Record<string, unknown> | null {
  if (!existsSync(file)) return null;
  try {
    return asRecord(JSON.parse(readFileSync(file, "utf-8")));
  } catch {
    return null;
  }
}

function strVal(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function hostOf(rawUrl: string): string | undefined {
  try {
    return new URL(rawUrl).host || undefined;
  } catch {
    return undefined;
  }
}

interface ParsedClaudeCliState {
  doc: Record<string, unknown> | null;
  docEnv: Record<string, string>;
  docModel: string;
  availableModels: string[];
  baseUrl: string;
  token: string;
  authMode: "auth_token" | "api_key";
  hasSettingsEndpoint: boolean;
  hasCloudProvider: boolean;
  hasApiKeyHelper: boolean;
  hasProcessEnvAuth: boolean;
  hasOAuth: boolean;
  oauthEmail?: string;
  envBaseUrl: string;
  envModel: string;
}

function readOAuthPayload(file: string): Record<string, unknown> | null {
  const doc = readJsonSyncSafe(file);
  const oauth = asRecord(doc?.claudeAiOauth);
  if (!oauth) return null;
  const accessToken = strVal(oauth.accessToken);
  const refreshToken = strVal(oauth.refreshToken);
  return accessToken || refreshToken ? oauth : null;
}

function inspectClaudeCliState(): ParsedClaudeCliState {
  const doc = readJsonSyncSafe(CLAUDE_SETTINGS_PATH);
  const rawEnv = asRecord(doc?.env);
  const docEnv: Record<string, string> = {};
  if (rawEnv) {
    for (const [k, v] of Object.entries(rawEnv)) {
      if (k === "CLAUDE_CONFIG_DIR") continue;
      const s = strVal(v);
      if (s) docEnv[k] = s;
    }
  }

  const docModel = strVal(doc?.model);
  const availableModels = Array.isArray(doc?.availableModels)
    ? doc.availableModels.map((x) => strVal(x)).filter(Boolean)
    : [];

  const baseUrl = docEnv.ANTHROPIC_BASE_URL ?? "";
  const apiKey = docEnv.ANTHROPIC_API_KEY ?? "";
  const authToken = docEnv.ANTHROPIC_AUTH_TOKEN ?? "";
  const token = authToken || apiKey;
  const authMode: "auth_token" | "api_key" = !authToken && apiKey ? "api_key" : "auth_token";
  const hasSettingsEndpoint = Boolean(baseUrl || token);
  const hasCloudProvider = Boolean(
    docEnv.CLAUDE_CODE_USE_BEDROCK ||
      docEnv.CLAUDE_CODE_USE_VERTEX ||
      docEnv.CLAUDE_CODE_USE_FOUNDRY,
  );
  const hasApiKeyHelper = strVal(doc?.apiKeyHelper).length > 0;

  const envBaseUrl = strVal(process.env.ANTHROPIC_BASE_URL);
  const envApiKey = strVal(process.env.ANTHROPIC_API_KEY);
  const envAuthToken = strVal(process.env.ANTHROPIC_AUTH_TOKEN);
  const envModel = strVal(process.env.ANTHROPIC_MODEL);
  const hasProcessCloud = Boolean(
    strVal(process.env.CLAUDE_CODE_USE_BEDROCK) ||
      strVal(process.env.CLAUDE_CODE_USE_VERTEX) ||
      strVal(process.env.CLAUDE_CODE_USE_FOUNDRY),
  );
  const hasProcessEnvAuth = Boolean(envApiKey || envAuthToken || hasProcessCloud);

  const claudeCreds = readOAuthPayload(CLAUDE_CREDENTIALS_PATH);
  const mcodeCreds = readOAuthPayload(MCODE_CREDENTIALS_PATH);
  const claudeJson = readJsonSyncSafe(CLAUDE_JSON_PATH);
  const oauthAccount = asRecord(claudeJson?.oauthAccount);
  const oauthEmail = strVal(oauthAccount?.emailAddress) || undefined;
  const hasOAuth = Boolean(claudeCreds || mcodeCreds || oauthAccount);

  return {
    doc,
    docEnv,
    docModel,
    availableModels,
    baseUrl,
    token,
    authMode,
    hasSettingsEndpoint,
    hasCloudProvider,
    hasApiKeyHelper,
    hasProcessEnvAuth,
    hasOAuth,
    oauthEmail,
    envBaseUrl,
    envModel,
  };
}

function collectModels(
  state: ParsedClaudeCliState,
): { models: CustomModelEntry[]; tierModels?: ClaudeTierModels; defaultModel: string } {
  const models: CustomModelEntry[] = [];
  const pushModel = (raw: string, displayName?: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    if (trimmed === CLAUDE_CLI_DEFAULT_MODEL) {
      if (!models.some((m) => m.id === CLAUDE_CLI_DEFAULT_MODEL)) {
        models.push({ id: CLAUDE_CLI_DEFAULT_MODEL });
      }
      return;
    }
    const supports1m = /\[1m\]$/i.test(trimmed);
    const id = strip1MSuffix(trimmed);
    if (!id) return;
    const existing = models.find((m) => m.id === id);
    if (existing) {
      if (supports1m) existing.supports1m = true;
      if (displayName && !existing.displayName) existing.displayName = displayName;
      return;
    }
    const resolvedDisplayName = displayName ?? OFFICIAL_ALIAS_LABELS[id];
    models.push({
      id,
      ...(resolvedDisplayName ? { displayName: resolvedDisplayName } : {}),
      ...(supports1m ? { supports1m: true } : {}),
    });
  };

  const env = state.docEnv;
  const envDefaultModel = env.ANTHROPIC_MODEL ?? "";
  const sonnet = strip1MSuffix(env.ANTHROPIC_DEFAULT_SONNET_MODEL ?? env.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME ?? "");
  const opus = strip1MSuffix(env.ANTHROPIC_DEFAULT_OPUS_MODEL ?? "");
  const fable = strip1MSuffix(env.ANTHROPIC_DEFAULT_FABLE_MODEL ?? "");
  const haiku = strip1MSuffix(env.ANTHROPIC_DEFAULT_HAIKU_MODEL ?? env.ANTHROPIC_SMALL_FAST_MODEL ?? "");
  const subagent = strip1MSuffix(env.CLAUDE_CODE_SUBAGENT_MODEL ?? "");

  if (state.hasSettingsEndpoint) {
    pushModel(state.docModel);
    pushModel(envDefaultModel);
    pushModel(env.ANTHROPIC_DEFAULT_SONNET_MODEL ?? env.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME ?? "");
    pushModel(env.ANTHROPIC_DEFAULT_OPUS_MODEL ?? "");
    pushModel(env.ANTHROPIC_DEFAULT_FABLE_MODEL ?? "");
    pushModel(env.ANTHROPIC_DEFAULT_HAIKU_MODEL ?? env.ANTHROPIC_SMALL_FAST_MODEL ?? "");
    for (const m of state.availableModels) pushModel(m);
    pushModel(env.CLAUDE_CODE_SUBAGENT_MODEL ?? "");

    if (models.length === 0) {
      pushModel(CLAUDE_CLI_DEFAULT_MODEL);
    }

    const tierModels: ClaudeTierModels = {};
    const defaultBare = strip1MSuffix(state.docModel || envDefaultModel);
    if (defaultBare) tierModels.defaultModel = defaultBare;
    if (sonnet) tierModels.sonnet = sonnet;
    if (opus) tierModels.opus = opus;
    if (fable) tierModels.fable = fable;
    if (haiku) tierModels.haiku = haiku;
    if (subagent) tierModels.subagent = subagent;

    return {
      models,
      tierModels: Object.keys(tierModels).length > 0 ? tierModels : undefined,
      defaultModel: defaultBare || models[0].id,
    };
  }

  // Official Anthropic / OAuth / Bedrock / Vertex / process.env path:
  const explicitDefault = strip1MSuffix(state.docModel || envDefaultModel || state.envModel);
  pushModel(state.docModel);
  pushModel(envDefaultModel);
  pushModel(state.envModel);
  for (const m of state.availableModels) pushModel(m);
  pushModel(env.ANTHROPIC_DEFAULT_SONNET_MODEL ?? "");
  pushModel(env.ANTHROPIC_DEFAULT_OPUS_MODEL ?? "");
  pushModel(env.ANTHROPIC_DEFAULT_FABLE_MODEL ?? "");
  pushModel(env.ANTHROPIC_DEFAULT_HAIKU_MODEL ?? env.ANTHROPIC_SMALL_FAST_MODEL ?? "");

  if (!explicitDefault) {
    // Keep "CLI 默认" first when the user hasn't pinned a specific model.
    models.unshift({ id: CLAUDE_CLI_DEFAULT_MODEL });
  } else {
    pushModel(CLAUDE_CLI_DEFAULT_MODEL);
  }
  for (const alias of OFFICIAL_ALIAS_MODELS) {
    pushModel(alias.id, alias.displayName);
  }

  return {
    models,
    defaultModel: explicitDefault || CLAUDE_CLI_DEFAULT_MODEL,
  };
}

/**
 * Inspect the user's local Claude CLI configuration and return a desensitized
 * model-group descriptor, or `null` when no Claude CLI endpoint/auth is
 * detectable.
 */
export function detectClaudeCliModelConfig(): ClaudeCliModelConfig | null {
  const state = inspectClaudeCliState();
  const ready =
    state.hasSettingsEndpoint ||
    state.hasCloudProvider ||
    state.hasApiKeyHelper ||
    state.hasProcessEnvAuth ||
    state.hasOAuth;
  if (!ready) return null;

  const { models, tierModels, defaultModel } = collectModels(state);

  let source: ClaudeCliModelSource;
  let sourceLabel: string;
  let host: string | undefined;

  if (state.hasSettingsEndpoint || state.hasCloudProvider || state.hasApiKeyHelper || Object.keys(state.docEnv).length > 0 || state.docModel) {
    source = "claude-settings";
    sourceLabel = "~/.claude/settings.json";
    host = state.baseUrl ? hostOf(state.baseUrl) : (state.envBaseUrl ? hostOf(state.envBaseUrl) : undefined);
  } else if (state.hasOAuth) {
    source = "oauth";
    sourceLabel = state.oauthEmail ? `Claude CLI (${state.oauthEmail})` : "Claude CLI";
  } else {
    source = "env";
    sourceLabel = "process.env";
    host = state.envBaseUrl ? hostOf(state.envBaseUrl) : undefined;
  }

  return {
    id: CLAUDE_CLI_CONFIG_ID,
    source,
    sourceLabel,
    ...(host ? { host } : {}),
    models,
    ...(tierModels ? { tierModels } : {}),
    defaultModel,
  };
}

/**
 * Sync `claudeAiOauth` from `~/.claude/.credentials.json` into Mcode's
 * isolated `~/.mcode/.credentials.json` when missing or stale, preserving any
 * unrelated keys (e.g. `mcpOAuth`).
 */
async function syncClaudeOAuthCredentialsIfNeeded(): Promise<void> {
  const srcOAuth = readOAuthPayload(CLAUDE_CREDENTIALS_PATH);
  if (!srcOAuth) return;

  const dstDoc = readJsonSyncSafe(MCODE_CREDENTIALS_PATH) ?? {};
  const dstOAuth = asRecord(dstDoc.claudeAiOauth);

  const srcExpires = typeof srcOAuth.expiresAt === "number" ? srcOAuth.expiresAt : 0;
  const dstExpires = typeof dstOAuth?.expiresAt === "number" ? dstOAuth.expiresAt : 0;
  const dstHasToken = Boolean(strVal(dstOAuth?.accessToken) || strVal(dstOAuth?.refreshToken));

  if (dstHasToken && dstExpires >= srcExpires && strVal(dstOAuth?.accessToken) === strVal(srcOAuth.accessToken)) {
    return;
  }

  try {
    await fs.mkdir(MCODE_CONFIG_DIR, { recursive: true });
    const nextDoc = { ...dstDoc, claudeAiOauth: srcOAuth };
    await fs.writeFile(MCODE_CREDENTIALS_PATH, JSON.stringify(nextDoc, null, 2), {
      encoding: "utf-8",
      mode: 0o600,
    });
    log.info("claude cli: synced claudeAiOauth credentials to ~/.mcode/.credentials.json");
  } catch (err) {
    log.warn(`claude cli: failed to sync OAuth credentials: ${(err as Error).message}`);
  }
}

export interface ClaudeCliTurnResolution {
  apiConfig?: ApiConfig;
  modelForReq?: string;
  cliExtraEnv?: Record<string, string>;
  shadowMcodeManagedEnv: boolean;
}

/**
 * Resolve runtime configuration for a turn bound to {@link CLAUDE_CLI_CONFIG_ID}.
 */
export async function resolveClaudeCliTurnConfig(
  selectedModel: string,
): Promise<ClaudeCliTurnResolution> {
  const state = inspectClaudeCliState();
  const { models, tierModels } = collectModels(state);
  const env = state.docEnv;
  const isCliDefault = !selectedModel || selectedModel === "default" || selectedModel === CLAUDE_CLI_DEFAULT_MODEL;
  const explicitDefault = strip1MSuffix(state.docModel || env.ANTHROPIC_MODEL || "");

  if (state.hasSettingsEndpoint) {
    const chosenId = isCliDefault ? explicitDefault : strip1MSuffix(selectedModel);
    const chosenModels = chosenId
      ? (models.some((m) => m.id === chosenId)
          ? models
          : [...models.filter((m) => m.id !== CLAUDE_CLI_DEFAULT_MODEL), { id: chosenId }])
      : [];

    const timeoutNum = Number(env.API_TIMEOUT_MS ?? "");
    const customHeadersRaw = env.ANTHROPIC_CUSTOM_HEADERS ?? "";
    const parsedHeaders = customHeadersRaw ? parseCustomHeaderLines(customHeadersRaw) : undefined;

    const apiConfig: ApiConfig = {
      baseUrl: state.baseUrl || "https://api.anthropic.com",
      authToken: state.token,
      authMode: state.authMode,
      protocol: "anthropic",
      selectedModel: chosenId,
      models: chosenModels,
      ...(tierModels ? { tierModels } : {}),
      ...(tierModels?.subagent ? { subagentModel: tierModels.subagent } : {}),
      disableNonEssentialTraffic: env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC !== "0",
      ...(Number.isFinite(timeoutNum) && timeoutNum > 0 ? { timeoutMs: timeoutNum } : {}),
      ...(parsedHeaders && Object.keys(parsedHeaders).length > 0 ? { customHeaders: parsedHeaders } : {}),
    };

    const extraEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(env)) {
      if (!MANAGED_ENV_KEY_SET.has(k)) extraEnv[k] = v;
    }

    return {
      apiConfig,
      modelForReq: undefined,
      ...(Object.keys(extraEnv).length > 0 ? { cliExtraEnv: extraEnv } : {}),
      shadowMcodeManagedEnv: false,
    };
  }

  // Official OAuth / Bedrock / Vertex / process.env turn
  if (state.hasOAuth) {
    await syncClaudeOAuthCredentialsIfNeeded();
  }

  const extraEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    // If the user explicitly picked a model in Mcode, don't let a static
    // ANTHROPIC_MODEL in ~/.claude/settings.json override `--model`.
    if (!isCliDefault && k === "ANTHROPIC_MODEL") continue;
    extraEnv[k] = v;
  }

  const modelForReq = isCliDefault
    ? (explicitDefault || undefined)
    : strip1MSuffix(selectedModel);

  return {
    modelForReq,
    ...(Object.keys(extraEnv).length > 0 ? { cliExtraEnv: extraEnv } : {}),
    shadowMcodeManagedEnv: true,
  };
}

/**
 * Build a `--settings.env` shadowing map for official `Claude CLI` turns so any
 * stale `CLAUDE_MANAGED_ENV_KEYS` synced to `~/.mcode/settings.json` earlier
 * cannot hijack the turn.
 */
export function buildOfficialShadowingSettingsEnv(
  cliExtraEnv?: Record<string, string>,
): Record<string, string> {
  const disk = readJsonSyncSafe(MCODE_SETTINGS_PATH);
  const diskEnv = asRecord(disk?.env);
  const out: Record<string, string> = { ...(cliExtraEnv ?? {}) };
  if (!diskEnv) return out;

  for (const key of CLAUDE_MANAGED_ENV_KEYS) {
    if (key in diskEnv && !(key in out)) {
      out[key] = "";
    }
  }
  return out;
}
