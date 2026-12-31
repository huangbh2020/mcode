/**
 * Plugin Platform v2 (App Extensions) contracts — pure zod schemas & shared
 * types, zero runtime/Electron imports.
 *
 * Covers all four phases of `docs/plugin-platform-v2-plan.md`:
 *  - P1 `data`: Monaco editor themes, xterm terminal themes, Monarch syntaxes
 *  - P2 `sandboxed-ui`: isolated `<webview>` panels (`mcode-plugin-frame://`),
 *    right-sidebar `"plugins"` tab + optional `allowMainTab` synthetic main tab,
 *    versioned Host API (`pluginApi: 1`), `storage:own` / `settings:own`, events
 *  - P2.5 `customEditors`: document session sync (`text | bytes`, ≤64MiB)
 *  - P3 `trusted-worker`: Electron `utilityProcess` running `main` entry with
 *    panel↔worker RPC
 */
import { z } from "zod";

/** Plugin name charset — guards identifiers and on-disk directory names. */
export const PLUGIN_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/* ── Constants & settings keys ── */

export const PLUGIN_APP_MANIFEST_FILE = "mcode-plugin.json";
export const PLUGIN_APP_FRAME_SCHEME = "mcode-plugin-frame";
export const PLUGIN_APP_PARTITION_PREFIX = "persist:pluginapps-";
export const PLUGIN_PANEL_TAB_PREFIX = "plugin-panel:";

export const PLUGIN_APPS_INSTALLED_SETTING_KEY = "pluginApps.installed";
export const PLUGIN_APPS_ENABLED_SETTING_KEY = "pluginApps.enabled";
export const PLUGIN_APPS_DEV_FOLDERS_SETTING_KEY = "pluginApps.devFolders";
export const PLUGIN_APPS_PANEL_PLACEMENTS_SETTING_KEY = "pluginApps.panelPlacements";
export const PLUGIN_APPS_STORAGE_KEY_PREFIX = "pluginApps.storage.";
export const PLUGIN_APPS_SETTINGS_KEY_PREFIX = "pluginApps.settings.";
export const UI_TERMINAL_THEME_SETTING_KEY = "ui.terminalTheme";

export const PLUGIN_APP_API_VERSION = { major: 1, minor: 2 } as const;

export const PLUGIN_APP_MENTION_PREFIX_RE = /^[a-z][a-z0-9_-]{0,23}$/;
export const PLUGIN_TOOL_NAME_RE = /^[a-z][a-z0-9_]{1,47}$/;
export const RESERVED_MENTION_PREFIXES = [
  "file",
  "folder",
  "code",
  "web",
  "session",
] as const;

export const PLUGIN_APP_LIMITS = {
  maxFiles: 2000,
  maxTotalBytes: 50 * 1024 * 1024,
  maxEntryBytes: 10 * 1024 * 1024,
  maxTranspileBytes: 1 * 1024 * 1024,
  maxStorageValueBytes: 64 * 1024,
  maxStorageTotalBytes: 4 * 1024 * 1024,
  maxDocumentBytes: 64 * 1024 * 1024,
  maxMentionItemBytes: 32 * 1024,
  maxMentionTotalBytes: 96 * 1024,
  maxToolResultBytes: 64 * 1024,
  maxAiCompletePromptBytes: 32 * 1024,
  maxAiCompleteTokens: 2048,
  aiCompleteRateLimitPerMin: 20,
  maxWebhookTitleBytes: 256,
  maxWebhookBodyBytes: 8 * 1024,
  webhookSendRateLimitPerMin: 10,
} as const;

export const RESERVED_PLUGIN_PUBLISHERS = ["official", "mcode"] as const;

export const DEFAULT_PLUGIN_APPS_REPO_URL = "https://github.com/huangbh2020/mcode-plugins.git";

/* ── Execution tiers & capabilities ── */

export const PluginAppExecutionSchema = z.enum([
  "data",
  "declarative",
  "sandboxed-ui",
  "trusted-worker",
]);
export type PluginAppExecution = z.infer<typeof PluginAppExecutionSchema>;

export const PluginAppCapabilitySchema = z.enum([
  "themes:apply",
  "syntaxes:apply",
  "ui:panel",
  "ui:editor",
  "workspace:read",
  "session:read",
  "terminal:send",
  "storage:own",
  "settings:own",
  "shell:openExternal",
  "chat:mention",
  "chat:tools",
  "ai:complete",
  "notifications:webhook",
]);
export type PluginAppCapability = z.infer<typeof PluginAppCapabilitySchema>;

export const DATA_TIER_CAPABILITIES: readonly PluginAppCapability[] = [
  "themes:apply",
  "syntaxes:apply",
];

export const PluginAppPanelPlacementSchema = z.enum(["sidebar", "mainTab"]);
export type PluginAppPanelPlacement = z.infer<typeof PluginAppPanelPlacementSchema>;

export const PluginAppSurfaceSchema = z.enum(["panel", "editor"]);
export type PluginAppSurface = z.infer<typeof PluginAppSurfaceSchema>;

export const PluginAppSourceKindSchema = z.enum([
  "marketplace",
  "git",
  "zip",
  "local",
  "dev",
]);
export type PluginAppSourceKind = z.infer<typeof PluginAppSourceKindSchema>;

/* ── Localized text & manifest sub-schemas ── */

export const LocalizedTextSchema = z.union([
  z.string().min(1),
  z
    .object({
      zh: z.string().min(1),
      en: z.string().min(1),
    })
    .strict(),
]);
export type LocalizedText = z.infer<typeof LocalizedTextSchema>;

export const PluginAppEditorThemeContribSchema = z
  .object({
    id: z.string().regex(PLUGIN_NAME_RE),
    name: LocalizedTextSchema.optional(),
    path: z.string().min(1),
    dark: z.boolean(),
  })
  .strict();
export type PluginAppEditorThemeContrib = z.infer<typeof PluginAppEditorThemeContribSchema>;

export const PluginAppTerminalThemeContribSchema = z
  .object({
    id: z.string().regex(PLUGIN_NAME_RE),
    name: LocalizedTextSchema.optional(),
    path: z.string().min(1),
    dark: z.boolean().optional(),
  })
  .strict();
export type PluginAppTerminalThemeContrib = z.infer<typeof PluginAppTerminalThemeContribSchema>;

export const PluginAppSyntaxContribSchema = z
  .object({
    id: z.string().regex(PLUGIN_NAME_RE),
    extensions: z
      .array(z.string().regex(/^\.[A-Za-z0-9._-]+$/, "Extension must start with '.'"))
      .min(1),
    path: z.string().min(1),
    aliases: z.array(z.string().min(1)).optional(),
  })
  .strict();
export type PluginAppSyntaxContrib = z.infer<typeof PluginAppSyntaxContribSchema>;

export const PluginAppMentionContribSchema = z
  .object({
    id: z.string().regex(PLUGIN_NAME_RE),
    prefix: z
      .string()
      .regex(
        PLUGIN_APP_MENTION_PREFIX_RE,
        "Mention prefix must match ^[a-z][a-z0-9_-]{0,23}$",
      ),
    title: LocalizedTextSchema,
    description: LocalizedTextSchema.optional(),
    icon: z.string().min(1).max(128).optional(),
  })
  .strict();
export type PluginAppMentionContrib = z.infer<typeof PluginAppMentionContribSchema>;

export const PluginAppContributesSchema = z
  .object({
    themes: z
      .object({
        editor: z.array(PluginAppEditorThemeContribSchema).optional(),
        terminal: z.array(PluginAppTerminalThemeContribSchema).optional(),
      })
      .strict()
      .optional(),
    syntaxes: z.array(PluginAppSyntaxContribSchema).optional(),
    mentions: z.array(PluginAppMentionContribSchema).optional(),
  })
  .strict();
export type PluginAppContributes = z.infer<typeof PluginAppContributesSchema>;

export const PluginAppPanelSchema = z
  .object({
    id: z.string().regex(PLUGIN_NAME_RE),
    title: LocalizedTextSchema,
    entry: z.string().min(1),
    /** Optional panel icon: relative `.svg`/`.png`/`.webp`/`.jpg`/`.ico` path
     *  inside plugin root, a built-in icon name (e.g. "checklist", "database"),
     *  or an emoji. */
    icon: z.string().min(1).max(128).optional(),
    allowMainTab: z.boolean().optional(),
    defaultPlacement: PluginAppPanelPlacementSchema.optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.defaultPlacement === "mainTab" && val.allowMainTab !== true) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["defaultPlacement"],
        message: 'defaultPlacement "mainTab" requires allowMainTab: true',
      });
    }
  });
export type PluginAppPanel = z.infer<typeof PluginAppPanelSchema>;

export const PluginAppCustomEditorSchema = z
  .object({
    id: z.string().regex(PLUGIN_NAME_RE),
    title: LocalizedTextSchema.optional(),
    extensions: z
      .array(z.string().regex(/^\.[A-Za-z0-9._-]+$/, "Extension must start with '.'"))
      .min(1),
    entry: z.string().min(1),
    contentKind: z.enum(["text", "bytes"]).default("text"),
    readOnly: z.boolean().optional(),
  })
  .strict();
export type PluginAppCustomEditor = z.infer<typeof PluginAppCustomEditorSchema>;

export const PluginAppSettingFieldSchema = z
  .object({
    key: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
    title: LocalizedTextSchema,
    description: LocalizedTextSchema.optional(),
    type: z.enum(["string", "number", "boolean", "select"]),
    default: z.union([z.string(), z.number(), z.boolean()]),
    options: z
      .array(
        z
          .object({
            value: z.string(),
            label: LocalizedTextSchema,
          })
          .strict(),
      )
      .optional(),
    sensitive: z.boolean().optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.type === "string" && typeof val.default !== "string") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["default"], message: "Default must be string" });
    }
    if (val.type === "number" && typeof val.default !== "number") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["default"], message: "Default must be number" });
    }
    if (val.type === "boolean" && typeof val.default !== "boolean") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["default"], message: "Default must be boolean" });
    }
    if (val.type === "select") {
      if (!val.options || val.options.length === 0) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["options"], message: "Select field requires options" });
      } else if (typeof val.default !== "string" || !val.options.some((o) => o.value === val.default)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["default"],
          message: "Select default must match one of options[].value",
        });
      }
    }
  });
export type PluginAppSettingField = z.infer<typeof PluginAppSettingFieldSchema>;

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export const PluginAppManifestSchema = z
  .object({
    $schema: z.string().optional(),
    id: z.string().regex(PLUGIN_NAME_RE),
    version: z.string().regex(SEMVER_RE, "version must be valid semver (e.g. 1.0.0)"),
    displayName: LocalizedTextSchema,
    description: LocalizedTextSchema.optional(),
    /** Optional default plugin icon (inherited by panels that omit `icon`). */
    icon: z.string().min(1).max(128).optional(),
    engines: z
      .object({
        mcode: z.string().min(1),
      })
      .strict()
      .optional(),
    pluginApi: z.number().int().min(1).max(PLUGIN_APP_API_VERSION.major).optional(),
    execution: PluginAppExecutionSchema,
    capabilities: z.array(PluginAppCapabilitySchema).default([]),
    contributes: PluginAppContributesSchema.optional(),
    panels: z.array(PluginAppPanelSchema).optional(),
    customEditors: z.array(PluginAppCustomEditorSchema).optional(),
    settings: z.array(PluginAppSettingFieldSchema).optional(),
    /** P3 trusted-worker Node entry point (relative path inside plugin root). */
    main: z.string().min(1).optional(),
  })
  .strict()
  .superRefine((m, ctx) => {
    const capSet = new Set(m.capabilities);
    const hasPanels = (m.panels?.length ?? 0) > 0;
    const hasEditors = (m.customEditors?.length ?? 0) > 0;
    const hasSettings = (m.settings?.length ?? 0) > 0;
    const hasMain = typeof m.main === "string" && m.main.length > 0;

    if (m.execution === "data") {
      for (const cap of m.capabilities) {
        if (!DATA_TIER_CAPABILITIES.includes(cap)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["capabilities"],
            message: `Capability "${cap}" is not allowed in execution "data"`,
          });
        }
      }
      if (hasPanels) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["panels"],
          message: 'panels require execution "sandboxed-ui" or "trusted-worker"',
        });
      }
      if (hasEditors) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["customEditors"],
          message: 'customEditors require execution "sandboxed-ui" or "trusted-worker"',
        });
      }
      if (hasSettings) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["settings"],
          message: 'settings require execution "sandboxed-ui" or "trusted-worker"',
        });
      }
      if (hasMain) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["main"],
          message: 'main worker entry requires execution "trusted-worker"',
        });
      }
    }

    if (m.execution === "declarative") {
      if (hasPanels || hasEditors || hasMain) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["execution"],
          message: 'execution "declarative" cannot declare panels, customEditors, or main',
        });
      }
    }

    if (m.execution === "sandboxed-ui" && hasMain) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["main"],
        message: 'main worker entry requires execution "trusted-worker"',
      });
    }

    if (m.execution === "trusted-worker" && !hasMain) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["main"],
        message: 'execution "trusted-worker" must declare a "main" entry file',
      });
    }

    if (hasPanels && !capSet.has("ui:panel")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["capabilities"],
        message: 'Declaring panels requires capability "ui:panel"',
      });
    }
    if (hasEditors && !capSet.has("ui:editor")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["capabilities"],
        message: 'Declaring customEditors requires capability "ui:editor"',
      });
    }
    if ((m.contributes?.themes?.editor?.length || m.contributes?.themes?.terminal?.length) && !capSet.has("themes:apply")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["capabilities"],
        message: 'Contributing themes requires capability "themes:apply"',
      });
    }
    if (m.contributes?.syntaxes?.length && !capSet.has("syntaxes:apply")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["capabilities"],
        message: 'Contributing syntaxes requires capability "syntaxes:apply"',
      });
    }
    if (m.contributes?.mentions?.length && !capSet.has("chat:mention")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["capabilities"],
        message: 'Contributing mentions requires capability "chat:mention"',
      });
    }
    if ((capSet.has("chat:mention") || capSet.has("chat:tools")) && m.execution !== "trusted-worker") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["capabilities"],
        message: 'Capabilities "chat:mention" and "chat:tools" require execution "trusted-worker"',
      });
    }
    if (capSet.has("ai:complete") && m.execution !== "sandboxed-ui" && m.execution !== "trusted-worker") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["capabilities"],
        message: 'Capability "ai:complete" requires execution "sandboxed-ui" or "trusted-worker"',
      });
    }
    if (
      capSet.has("notifications:webhook") &&
      m.execution !== "sandboxed-ui" &&
      m.execution !== "trusted-worker"
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["capabilities"],
        message:
          'Capability "notifications:webhook" requires execution "sandboxed-ui" or "trusted-worker"',
      });
    }
    const reservedMentions = new Set<string>(RESERVED_MENTION_PREFIXES);
    for (const mention of m.contributes?.mentions ?? []) {
      if (reservedMentions.has(mention.prefix)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["contributes", "mentions"],
          message: `Mention prefix "${mention.prefix}" is reserved by the host`,
        });
      }
    }

    // Duplicate ID checks within the same manifest
    const checkUnique = (ids: string[] | undefined, pathKey: string) => {
      if (!ids) return;
      const seen = new Set<string>();
      for (const id of ids) {
        if (seen.has(id)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [pathKey],
            message: `Duplicate id "${id}" in ${pathKey}`,
          });
        }
        seen.add(id);
      }
    };
    checkUnique(m.panels?.map((p) => p.id), "panels");
    checkUnique(m.customEditors?.map((e) => e.id), "customEditors");
    checkUnique(m.settings?.map((s) => s.key), "settings");
    checkUnique(m.contributes?.themes?.editor?.map((t) => t.id), "contributes");
    checkUnique(m.contributes?.themes?.terminal?.map((t) => t.id), "contributes");
    checkUnique(m.contributes?.syntaxes?.map((s) => s.id), "contributes");
    checkUnique(m.contributes?.mentions?.map((mt) => mt.id), "contributes");
    checkUnique(m.contributes?.mentions?.map((mt) => mt.prefix), "contributes");
  });
export type PluginAppManifest = z.infer<typeof PluginAppManifestSchema>;

/* ── Approval snapshot & diff ── */

export interface PluginAppContributesSummary {
  editorThemes: string[];
  terminalThemes: string[];
  syntaxes: string[];
  panels: string[];
  customEditors: string[];
  mentions: string[];
  hasMainWorker: boolean;
}

export interface PluginAppApprovalSnapshot {
  execution: PluginAppExecution;
  capabilities: PluginAppCapability[];
  contributes: PluginAppContributesSummary;
  sourceKind: PluginAppSourceKind;
  sourceIdentity: string;
}

export interface PluginAppApprovalDiff {
  previousFingerprint: string | null;
  nextFingerprint: string;
  executionChanged: { from: PluginAppExecution; to: PluginAppExecution } | null;
  addedCapabilities: PluginAppCapability[];
  addedPanels: string[];
  addedCustomEditors: string[];
  addedMentions: string[];
  addedMainEntry: boolean;
  sourceChanged: boolean;
}

/* ── Installed / runtime state exposed to renderer ── */

export type PluginAppWorkerStatus = "stopped" | "starting" | "running" | "crashed";

export interface ResolvedPluginIcon {
  /**
   * - `mask`: monochrome SVG data URL (`currentColor`) rendered via CSS mask so it follows theme colors
   * - `image`: raster or multi-color SVG data URL rendered via `<img>`
   * - `builtin`: semantic built-in icon name (e.g. "checklist", "database")
   * - `text`: emoji / short glyph
   */
  kind: "mask" | "image" | "builtin" | "text";
  value: string;
}

export interface PluginAppInfo {
  /** Unique key `<publisher>.<id>`. */
  key: string;
  id: string;
  publisher: string;
  version: string;
  displayName: LocalizedText;
  description?: LocalizedText;
  /** Resolved plugin-level icon (optional). */
  resolvedIcon?: ResolvedPluginIcon;
  /** Resolved icon per panel id (falls back to plugin-level icon). */
  resolvedPanelIcons?: Record<string, ResolvedPluginIcon>;
  execution: PluginAppExecution;
  capabilities: PluginAppCapability[];
  sourceKind: PluginAppSourceKind;
  sourceIdentity: string;
  installPath: string;
  isDev: boolean;
  enabled: boolean;
  approved: boolean;
  needsReapproval: boolean;
  fingerprint: string;
  approvalDiff?: PluginAppApprovalDiff;
  installedAt: number;
  /** Git commit the install was cut from (git / catalog sources); absent for local/zip/dev. */
  installedCommit?: string;
  panels: PluginAppPanel[];
  customEditors: PluginAppCustomEditor[];
  mentions: PluginAppMentionContrib[];
  settingsSchema: PluginAppSettingField[];
  contributesSummary: PluginAppContributesSummary;
  workerStatus?: PluginAppWorkerStatus;
  error?: string;
}

/* ── Data contributions loaded from enabled plugins (Phase 1) ── */

export interface LoadedPluginEditorTheme {
  pluginKey: string;
  id: string;
  name: LocalizedText;
  dark: boolean;
  swatch: {
    background: string;
    keyword: string;
    string: string;
    number: string;
    comment: string;
  };
  data: {
    base: "vs" | "vs-dark" | "hc-black" | "hc-light";
    inherit: boolean;
    rules: Array<{ token: string; foreground?: string; background?: string; fontStyle?: string }>;
    colors: Record<string, string>;
  };
}

export interface LoadedPluginTerminalTheme {
  pluginKey: string;
  id: string;
  name: LocalizedText;
  dark: boolean;
  theme: Record<string, string>;
}

export interface LoadedPluginSyntax {
  pluginKey: string;
  id: string;
  extensions: string[];
  aliases: string[];
  monarch: Record<string, unknown>;
}

export interface PluginAppDataContributions {
  editorThemes: LoadedPluginEditorTheme[];
  terminalThemes: LoadedPluginTerminalTheme[];
  syntaxes: LoadedPluginSyntax[];
}

/* ── Host API errors & events ── */

export const PluginHostErrorCodeSchema = z.enum([
  "invalid_params",
  "not_permitted",
  "cancelled",
  "rate_limited",
  "too_large",
  "conflict",
  "action_failed",
]);
export type PluginHostErrorCode = z.infer<typeof PluginHostErrorCodeSchema>;

export interface PluginHostCallResult {
  ok: boolean;
  data?: unknown;
  error?: {
    code: PluginHostErrorCode;
    message: string;
    retryAfterMs?: number;
    details?: unknown;
  };
}

export interface PluginAppLogEntry {
  pluginKey: string;
  level: "info" | "warn" | "error";
  message: string;
  source?: string;
  line?: number;
  timestamp: number;
}

export type PluginAppPushEvent =
  | { kind: "changed" }
  | { kind: "reloadFrame"; pluginKey: string }
  | { kind: "log"; entry: PluginAppLogEntry }
  | { kind: "workerStatus"; pluginKey: string; status: PluginAppWorkerStatus; error?: string }
  | { kind: "revealPanel"; pluginKey: string; panelId: string; placement?: PluginAppPanelPlacement };

/* ── Chat mentions & tools (pluginApi 1.1: chat:mention / chat:tools / ai:complete) ── */

export interface PluginMentionDescriptor {
  pluginKey: string;
  pluginId: string;
  displayName: LocalizedText;
  mentionId: string;
  /** Raw manifest prefix (e.g. "db"). */
  prefix: string;
  /** Disambiguated prefix used in UI (`<prefix>` or `<pluginId>.<prefix>` on collision). */
  effectivePrefix: string;
  needsDisambiguation: boolean;
  title: LocalizedText;
  description?: LocalizedText;
  icon?: string;
  resolvedIcon?: ResolvedPluginIcon;
}

export interface PluginMentionBadge {
  text: string;
  tone?: "neutral" | "info" | "success" | "warning" | "danger";
}

export interface PluginMentionCandidate {
  id: string;
  label: string;
  detail?: string;
  group?: string;
  icon?: string;
  badge?: PluginMentionBadge;
}

export interface PluginMentionResolveResult {
  contextText: string;
  summary?: string;
  suggestedTools?: string[];
  truncated?: boolean;
}

export const PluginMentionRefSchema = z.object({
  pluginKey: z.string().min(1),
  mentionId: z.string().min(1),
  itemId: z.string().min(1),
  label: z.string().min(1),
  prefix: z.string().min(1),
  /** Optional pre-resolved context text (validated & capped in main). */
  contextText: z.string().optional(),
  summary: z.string().optional(),
  suggestedTools: z.array(z.string()).optional(),
});
export type PluginMentionRef = z.infer<typeof PluginMentionRefSchema>;

export const PluginAppsSearchMentionSchema = z.object({
  pluginKey: z.string().min(1),
  mentionId: z.string().min(1),
  query: z.string(),
  limit: z.number().int().min(1).max(50).optional(),
});
export type PluginAppsSearchMentionInput = z.infer<typeof PluginAppsSearchMentionSchema>;

export const PluginAppsResolveMentionSchema = z.object({
  pluginKey: z.string().min(1),
  mentionId: z.string().min(1),
  itemId: z.string().min(1),
});
export type PluginAppsResolveMentionInput = z.infer<typeof PluginAppsResolveMentionSchema>;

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

/* ── Custom editor session types (Phase 2.5) ── */

export interface PluginEditorOpenResult {
  ok: boolean;
  sessionId?: string;
  version?: number;
  contentKind?: "text" | "bytes";
  readOnly?: boolean;
  error?: string;
  errorCode?: PluginHostErrorCode;
}

export interface PluginEditorExternalSyncInput {
  sessionId: string;
  content: string;
}

/* ── IPC Input Schemas ── */

export const PluginAppsInstallLocalSchema = z.object({
  localPath: z.string().min(1),
});
export type PluginAppsInstallLocalInput = z.infer<typeof PluginAppsInstallLocalSchema>;

export const PluginAppsInstallGitSchema = z.object({
  url: z.string().min(1),
  ref: z.string().optional(),
});
export type PluginAppsInstallGitInput = z.infer<typeof PluginAppsInstallGitSchema>;

export const PluginAppsInstallMarketplaceSchema = z.object({
  marketplace: z.string().min(1),
  name: z.string().min(1),
});
export type PluginAppsInstallMarketplaceInput = z.infer<typeof PluginAppsInstallMarketplaceSchema>;

export const PluginAppsApproveSchema = z.object({
  key: z.string().min(1),
  fingerprint: z.string().min(1),
  enable: z.boolean().optional(),
});
export type PluginAppsApproveInput = z.infer<typeof PluginAppsApproveSchema>;

export const PluginAppsSetEnabledSchema = z.object({
  key: z.string().min(1),
  enabled: z.boolean(),
});
export type PluginAppsSetEnabledInput = z.infer<typeof PluginAppsSetEnabledSchema>;

export const PluginAppsRemoveSchema = z.object({
  key: z.string().min(1),
});
export type PluginAppsRemoveInput = z.infer<typeof PluginAppsRemoveSchema>;

export const PluginAppsDevAddSchema = z.object({
  folderPath: z.string().min(1),
});
export type PluginAppsDevAddInput = z.infer<typeof PluginAppsDevAddSchema>;

export const PluginAppsDevRemoveSchema = z.object({
  folderPath: z.string().min(1),
});
export type PluginAppsDevRemoveInput = z.infer<typeof PluginAppsDevRemoveSchema>;

export const PluginAppsDiscoverInProjectSchema = z.object({
  projectPath: z.string().min(1),
});
export type PluginAppsDiscoverInProjectInput = z.infer<typeof PluginAppsDiscoverInProjectSchema>;

export interface PluginAppProjectCandidate {
  folderPath: string;
  id: string;
  displayName: LocalizedText;
  description?: LocalizedText;
  execution: PluginAppExecution;
  alreadyMounted: boolean;
  error?: string;
}

export interface PluginAppCatalogEntry {
  key: string;
  id: string;
  publisher: string;
  version: string;
  displayName: LocalizedText;
  description?: LocalizedText;
  resolvedIcon?: ResolvedPluginIcon;
  execution: PluginAppExecution;
  capabilities: PluginAppCapability[];
  subpath: string;
  repoUrl: string;
  installedKey?: string;
  installedVersion?: string;
  installedEnabled?: boolean;
  needsReapproval?: boolean;
  devMountedKey?: string;
  error?: string;
}

export const PluginAppsCatalogListSchema = z.object({
  refresh: z.boolean().optional(),
});
export type PluginAppsCatalogListInput = z.infer<typeof PluginAppsCatalogListSchema>;

export const PluginAppsCatalogInstallSchema = z.object({
  subpath: z.string().min(1),
});
export type PluginAppsCatalogInstallInput = z.infer<typeof PluginAppsCatalogInstallSchema>;

export { MCODE_PLUGIN_AUTHOR_SPEC, buildPluginAuthorPrompt } from "./pluginAuthorPrompt.js";

export const PluginAppsGetSettingsSchema = z.object({
  key: z.string().min(1),
});
export type PluginAppsGetSettingsInput = z.infer<typeof PluginAppsGetSettingsSchema>;

export const PluginAppsSetSettingsSchema = z.object({
  key: z.string().min(1),
  values: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
});
export type PluginAppsSetSettingsInput = z.infer<typeof PluginAppsSetSettingsSchema>;

export const PluginAppsRegisterFrameSchema = z.object({
  webContentsId: z.number().int().positive(),
  pluginKey: z.string().min(1),
  surface: PluginAppSurfaceSchema,
  targetId: z.string().min(1),
  placement: PluginAppPanelPlacementSchema.optional(),
  editorSessionId: z.string().optional(),
});
export type PluginAppsRegisterFrameInput = z.infer<typeof PluginAppsRegisterFrameSchema>;

export const PluginAppsEditorOpenSchema = z.object({
  pluginKey: z.string().min(1),
  editorId: z.string().min(1),
  filePath: z.string().min(1),
  readOnly: z.boolean().optional(),
});
export type PluginAppsEditorOpenInput = z.infer<typeof PluginAppsEditorOpenSchema>;

export const PluginAppsEditorCloseSchema = z.object({
  sessionId: z.string().min(1),
});
export type PluginAppsEditorCloseInput = z.infer<typeof PluginAppsEditorCloseSchema>;

export const PluginAppsEditorFlushSchema = z.object({
  sessionId: z.string().min(1),
  timeoutMs: z.number().int().min(100).max(5000).optional(),
});
export type PluginAppsEditorFlushInput = z.infer<typeof PluginAppsEditorFlushSchema>;

export const PluginAppsEditorSaveSchema = z.object({
  sessionId: z.string().min(1),
});
export type PluginAppsEditorSaveInput = z.infer<typeof PluginAppsEditorSaveSchema>;

export const PluginAppsEditorReloadSchema = z.object({
  sessionId: z.string().min(1),
});
export type PluginAppsEditorReloadInput = z.infer<typeof PluginAppsEditorReloadSchema>;

export const PluginAppsWorkerActionSchema = z.object({
  key: z.string().min(1),
  action: z.enum(["start", "stop", "restart"]),
});
export type PluginAppsWorkerActionInput = z.infer<typeof PluginAppsWorkerActionSchema>;

/**
 * Re-copy a `local` / `zip` install from its recorded source path
 * (`sourceIdentity`) so edits made in the source folder reach the installed
 * copy. Approval is preserved when the manifest fingerprint is unchanged.
 */
export const PluginAppsResyncSchema = z.object({
  key: z.string().min(1),
});
export type PluginAppsResyncInput = z.infer<typeof PluginAppsResyncSchema>;

/** Pull the newest commit of a git-sourced install (same flow as a fresh install). */
export const PluginAppsUpdateSchema = z.object({
  key: z.string().min(1),
});
export type PluginAppsUpdateInput = z.infer<typeof PluginAppsUpdateSchema>;

export const PluginAppsCheckUpdatesSchema = z.object({
  /** Bypass the 60s result cache (manual "check now"). */
  force: z.boolean().optional(),
});
export type PluginAppsCheckUpdatesInput = z.infer<typeof PluginAppsCheckUpdatesSchema>;

/** Per-plugin outcome of `pluginApps.checkUpdates`. */
export interface PluginAppUpdateInfo {
  key: string;
  hasUpdate: boolean;
  currentVersion?: string;
  latestVersion?: string;
  currentCommit?: string;
  latestCommit?: string;
  /** Source has no resolvable git URL (local / zip / marketplace relative path) — nothing to check. */
  skipped?: boolean;
  error?: string;
}

export interface PluginAppUpdateCheckResult {
  ok: boolean;
  /** One entry per installed plugin that has a git source (skipped ones included when relevant). */
  results: PluginAppUpdateInfo[];
  checkedAt: number;
}

/** Helper: build synthetic tab key for a plugin panel opened in the main editor strip. */
export function makePluginPanelTabKey(pluginKey: string, panelId: string): string {
  return `${PLUGIN_PANEL_TAB_PREFIX}${pluginKey}:${panelId}`;
}

/** Helper: parse synthetic tab key back to `{ pluginKey, panelId }`, or null. */
export function parsePluginPanelTabKey(tabKey: string): { pluginKey: string; panelId: string } | null {
  if (!tabKey.startsWith(PLUGIN_PANEL_TAB_PREFIX)) return null;
  const rest = tabKey.slice(PLUGIN_PANEL_TAB_PREFIX.length);
  const colon = rest.indexOf(":");
  if (colon <= 0 || colon >= rest.length - 1) return null;
  return { pluginKey: rest.slice(0, colon), panelId: rest.slice(colon + 1) };
}

/** Whether a custom editor defaults to read-only (explicit `readOnly`, else true for `"bytes"`). */
export function isCustomEditorReadOnly(
  editor: Pick<PluginAppCustomEditor, "contentKind" | "readOnly">,
): boolean {
  return editor.readOnly ?? editor.contentKind === "bytes";
}

/** Whether the host breadcrumb should hide the text/source edit toggle (✎) for this custom editor. */
export function shouldHideCustomEditorSourceToggle(
  editor: Pick<PluginAppCustomEditor, "contentKind" | "readOnly">,
): boolean {
  return editor.contentKind === "bytes" || isCustomEditorReadOnly(editor);
}
