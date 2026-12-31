import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Menu } from "@base-ui/react/menu";
import { cn } from "@renderer/lib/cn.js";
import { isElectron } from "@renderer/lib/platform.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import {
  IconAlertTriangle,
  IconCheck,
  IconChevronLeft,
  IconChevronRight,
  IconCpu,
  IconLoader2,
  IconPlus,
  IconRefresh,
  IconTrash,
  IconUser,
} from "@renderer/lib/icons.js";
import {
  resolveEffectiveAntigravityAccountId,
  resolveSessionAntigravityAccountId,
  useSessionStore,
} from "@renderer/stores/sessionStore.js";
import { useAntigravityUsageStore } from "@renderer/stores/antigravityUsageStore.js";
import { useSuppressBrowserView } from "@renderer/hooks/useSuppressBrowserView.js";
import { useNarrowViewport } from "@renderer/hooks/useNarrowViewport.js";
import { resolveEffortLevels } from "@renderer/lib/thinkingLevels.js";
import { modelInitial } from "@renderer/lib/modelAvatar.js";
import { ModelAvatar } from "./ModelAvatar.js";
import { EFFORT_HINT_KEYS } from "./EffortPermissionControl.js";
import { AntigravityAccountDialog } from "./AntigravityAccountDialog.js";
import type { BuiltinModelOption, ThinkingLevelOption } from "@contracts/provider";
import {
  CLAUDE_CLI_CONFIG_ID,
  CLAUDE_CLI_DEFAULT_MODEL,
  type ClaudeMenuRoleKey,
} from "@contracts/customModel";
import type { AntigravityAuthMethod } from "@contracts/ipc";

const EMPTY_AGY_MODELS: BuiltinModelOption[] = [];
const EMPTY_AGY_VARIANTS: Record<string, string[]> = {};

/**
 * Merged model + thinking-level picker for the composer toolbar (one chip,
 * one popover — the model and its effort ladder share a single surface, so
 * picking either never costs a second click).
 *
 * The model surface is provider-driven, not hardcoded:
 *   - claude: the custom-endpoint configs (user-defined gateways, each with a
 *     flat model list). No built-in aliases in the menu (users pick from
 *     their configured endpoints).
 *   - pi / codex / opencode: dynamically discovered models
 *     (`piAvailableModels` / `codexAvailableModels` / `opencodeAvailableModels`)
 *     grouped by supplier.
 *   - other future providers: `capabilities.builtinModels` as a flat list.
 *
 * The popover has two views sharing one surface (drill-down replaces the old
 * hover submenus):
 *   - models view: a header row for the ACTIVE group (config name / supplier)
 *     + its flat model list + the thinking-level slider. Clicking the header
 *     drills to…
 *   - configs view: the group list (claude configs / suppliers). Picking one
 *     selects its first model and flips back to the models view.
 *   - Providers without a group concept (builtin-only) render the flat list
 *     with no header. Opening resets the view: models when a group is (or can
 *     be) implied, the config list otherwise.
 *
 * Selection state is the pair (customModelId, model):
 *   - built-in alias → customModelId=null, model=<alias id>
 *   - custom model   → customModelId=<cfg id>, model=<one of cfg.models[].id>
 *
 * The thinking ladder comes from `resolveEffortLevels` — the SAME chain the
 * old standalone effort chip used (provider capabilities, filtered by the
 * model's OpenAI-protocol thinking declaration / pi model map / opencode
 * variants). Model declares no controllable effort → the slider section is
 * absent and the chip shows the model alone. Controlled mode (定时任务编辑弹窗)
 * binds the model surface to a LOCAL draft through `onPick` and hides the
 * slider — the editor keeps its own standalone effort chip.
 *
 * Built on @base-ui/react/menu: the popup renders through Menu.Portal
 * (document.body) so it isn't clipped by the composer card's overflow-hidden.
 * Model/group picks set closeOnClick=false — the popover stays open so the
 * ladder can be adjusted in the same interaction; Esc / outside click closes.
 *
 * Presentation: layout="pill" (default) renders the picker as a segment of
 * the composer's mini pill (`model · level`), labels collapse via the pill's
 * data-compact CSS shells; layout="row" (the collapsed-hosts toggle popup)
 * renders a full-width settings row and opens the popup to the RIGHT of the
 * row (cascading); on phone-class viewports it opens upward instead.
 */

/** Derive the host segment of a base URL for the secondary line. */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** Deterministic avatar hue per group key — stable across renders/sessions
 *  so a config's disc doesn't repaint between opens. */
const GROUP_AVATAR_COLORS = [
  "#4f83ff",
  "#8b5cf6",
  "#0ea5e9",
  "#f59e0b",
  "#f43f5e",
  "#14b8a6",
  "#6366f1",
  "#10b981",
];

function hashKey(key: string): number {
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return h;
}

function avatarColor(key: string): string {
  return GROUP_AVATAR_COLORS[hashKey(key) % GROUP_AVATAR_COLORS.length];
}

function initialOf(name: string): string {
  return name.trim().charAt(0).toUpperCase() || "•";
}

const CLAUDE_MENU_ROLES: readonly { key: ClaudeMenuRoleKey; label: string }[] = [
  { key: "sonnet", label: "Sonnet" },
  { key: "opus", label: "Opus" },
  { key: "fable", label: "Fable" },
  { key: "haiku", label: "Haiku" },
];

const strip1mSuffix = (s: string): string => s.replace(/(\[1m\])+$/i, "").trim();

/** A normalized model row: the provider-specific badge quirks (pi hardcodes
 *  "1M" for hint-carrying entries, opencode adds the Free pill) resolve into
 *  one typed shape so the popup renders one list for every provider. */
type NormBadge = { text: string; tone: "accent" | "neutral" | "success" };
type NormModel = {
  id: string;
  label: string;
  hint?: string;
  role?: ClaudeMenuRoleKey;
  roleLabel?: string;
  badges: NormBadge[];
};

/** A normalized group: claude → a custom-endpoint config; pi/codex/opencode
 *  → a supplier bucket of the dynamic model list. */
type NormGroup = {
  key: string;
  name: string;
  host?: string;
  rowTitle?: string;
  models: NormModel[];
};

const BADGE_TONE: Record<NormBadge["tone"], string> = {
  accent: "bg-accent/15 text-accent",
  neutral: "bg-surface-muted text-content-subtle",
  success: "bg-success/15 text-success",
};

type EffortRgb = readonly [number, number, number];
type EffortColorStop = { pos: number; rgb: EffortRgb };

/** Codex-style cool→warm reasoning spectrum: cyan → blue → violet → pink → orange.
 *  Must match the CSS `--effort-gradient` stops in `styles.css` so the thumb
 *  ring, glow, badge, and active tick label always match the track beneath. */
const EFFORT_TRACK_STOPS: readonly EffortColorStop[] = [
  { pos: 0, rgb: [6, 182, 212] },     // #06b6d4 cyan-500
  { pos: 0.28, rgb: [59, 130, 246] }, // #3b82f6 blue-500
  { pos: 0.56, rgb: [139, 92, 246] }, // #8b5cf6 violet-500
  { pos: 0.8, rgb: [236, 72, 153] },  // #ec4899 pink-500
  { pos: 1, rgb: [249, 115, 22] },    // #f97316 orange-500
];

/** High-contrast text counterparts (WCAG AA on light surface). */
const EFFORT_TEXT_LIGHT_STOPS: readonly EffortColorStop[] = [
  { pos: 0, rgb: [14, 116, 144] },    // #0e7490 cyan-700
  { pos: 0.28, rgb: [29, 78, 216] },  // #1d4ed8 blue-700
  { pos: 0.56, rgb: [109, 40, 217] }, // #6d28d9 violet-700
  { pos: 0.8, rgb: [190, 24, 93] },   // #be185d pink-700
  { pos: 1, rgb: [194, 65, 12] },     // #c2410c orange-700
];

/** Luminous text counterparts for dark surface. */
const EFFORT_TEXT_DARK_STOPS: readonly EffortColorStop[] = [
  { pos: 0, rgb: [34, 211, 238] },    // #22d3ee cyan-400
  { pos: 0.28, rgb: [96, 165, 250] }, // #60a5fa blue-400
  { pos: 0.56, rgb: [167, 139, 250] }, // #a78bfa violet-400
  { pos: 0.8, rgb: [244, 114, 182] }, // #f472b6 pink-400
  { pos: 1, rgb: [251, 146, 60] },    // #fb923c orange-400
];

function sampleEffortSpectrum(stops: readonly EffortColorStop[], t: number): string {
  const clamped = Math.min(1, Math.max(0, t));
  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    if (clamped >= a.pos && clamped <= b.pos) {
      const local = (clamped - a.pos) / Math.max(1e-6, b.pos - a.pos);
      const r = Math.round(a.rgb[0] + (b.rgb[0] - a.rgb[0]) * local);
      const g = Math.round(a.rgb[1] + (b.rgb[1] - a.rgb[1]) * local);
      const bl = Math.round(a.rgb[2] + (b.rgb[2] - a.rgb[2]) * local);
      return `rgb(${r} ${g} ${bl})`;
    }
  }
  const last = stops[stops.length - 1].rgb;
  return `rgb(${last[0]} ${last[1]} ${last[2]})`;
}

function shortStopLabel(option: ThinkingLevelOption, total: number): string {
  if (total <= 5) return option.label;
  switch (option.value) {
    case "default":
      return option.label === "Default" && total >= 7 ? "Def" : option.label;
    case "minimal":
      return "Min";
    case "medium":
      return "Med";
    case "xhigh":
      return total >= 8 ? "XH" : "XHigh";
    default:
      return option.label;
  }
}

/** Codex-style colorful discrete thinking-level slider: a recessed pill track
 *  with a soft spectrum preview, a full-spectrum gradient fill revealed up to
 *  the active stop (never squished), a glowing color-matched badge & knob,
 *  clickable scale labels underneath, and the active stop's hint line. */
function EffortSection({
  title,
  levels,
  value,
  effortLabel,
  onChange,
  hintOf,
}: {
  title: string;
  levels: ThinkingLevelOption[];
  value: string;
  effortLabel: string;
  onChange: (v: string) => void;
  hintOf: (m: ThinkingLevelOption) => string;
}) {
  const railRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);
  const [dragging, setDragging] = useState(false);
  const n = levels.length;
  const idx = levels.findIndex((l) => l.value === value);
  const safeIdx = idx < 0 ? 0 : idx;
  const ratio = n > 1 ? safeIdx / (n - 1) : 1;
  const pct = ratio * 100;
  const activeOption = idx >= 0 ? levels[idx] : undefined;
  const isOff = activeOption?.value === "off";
  const activeHint = activeOption ? hintOf(activeOption) : "";

  const accentColor = isOff ? "rgb(148 163 184)" : sampleEffortSpectrum(EFFORT_TRACK_STOPS, ratio);
  const textLight = isOff ? "rgb(71 85 105)" : sampleEffortSpectrum(EFFORT_TEXT_LIGHT_STOPS, ratio);
  const textDark = isOff ? "rgb(148 163 184)" : sampleEffortSpectrum(EFFORT_TEXT_DARK_STOPS, ratio);

  const fillClipPath =
    idx < 0 || isOff
      ? "inset(0 100% 0 0 round 9999px)"
      : `inset(0 calc((100% - 8px) * ${1 - ratio}) 0 0 round 9999px)`;

  const snapFromClientX = (clientX: number) => {
    const rail = railRef.current;
    if (!rail) return;
    const r = rail.getBoundingClientRect();
    const t = Math.min(1, Math.max(0, (clientX - r.left) / Math.max(1, r.width)));
    const next = levels[Math.round(t * (n - 1))];
    if (next && next.value !== value) onChange(next.value);
  };
  const endDrag = () => {
    draggingRef.current = false;
    setDragging(false);
  };
  const stepBy = (delta: number) => {
    const nextIdx = Math.min(n - 1, Math.max(0, safeIdx + delta));
    const next = levels[nextIdx];
    if (next && next.value !== value) onChange(next.value);
  };

  const themeVars = {
    "--effort-color": accentColor,
    "--effort-text-light": textLight,
    "--effort-text-dark": textDark,
  } as React.CSSProperties;

  return (
    <div
      className={cn(
        "model-effort mt-1.5 border-t border-edge/60 bg-surface-card/70 px-3 pb-2.5 pt-2.5",
        isOff && "is-off",
      )}
      style={themeVars}
    >
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-content-subtle">
          {title}
        </span>
        <span className="model-effort-badge">
          <span className="model-effort-badge-dot" aria-hidden />
          <span>{effortLabel}</span>
        </span>
      </div>

      <div
        className={cn("model-effort-slider", dragging && "dragging")}
        role="slider"
        tabIndex={0}
        aria-label={title}
        aria-valuemin={0}
        aria-valuemax={n - 1}
        aria-valuenow={safeIdx}
        aria-valuetext={effortLabel}
        onKeyDown={(e) => {
          if (e.key === "ArrowRight" || e.key === "ArrowUp") {
            e.preventDefault();
            e.stopPropagation();
            stepBy(1);
          } else if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
            e.preventDefault();
            e.stopPropagation();
            stepBy(-1);
          } else if (e.key === "Home") {
            e.preventDefault();
            e.stopPropagation();
            if (levels[0] && levels[0].value !== value) onChange(levels[0].value);
          } else if (e.key === "End") {
            e.preventDefault();
            e.stopPropagation();
            const last = levels[n - 1];
            if (last && last.value !== value) onChange(last.value);
          }
        }}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          draggingRef.current = true;
          setDragging(true);
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
          } catch {
            // Capture is a drag-quality nicety; taps already work without it.
          }
          snapFromClientX(e.clientX);
        }}
        onPointerMove={(e) => {
          if (draggingRef.current) snapFromClientX(e.clientX);
        }}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      >
        <div className="model-effort-glow" style={{ clipPath: fillClipPath }} aria-hidden />
        <div className="model-effort-track">
          <div className="model-effort-track-tint" aria-hidden />
          <div className="model-effort-fill" style={{ clipPath: fillClipPath }} aria-hidden />
        </div>
        <div className="model-effort-rail" ref={railRef}>
          {levels.map((m, i) => {
            const p = n > 1 ? (i / (n - 1)) * 100 : 50;
            const passed = !isOff && idx >= 0 && i < idx;
            const current = i === idx;
            return (
              <Fragment key={m.value}>
                {!current && (
                  <span
                    className={cn("model-effort-dot", passed && "is-passed")}
                    style={{ left: `${p}%` }}
                    aria-hidden
                  />
                )}
                <button
                  type="button"
                  tabIndex={-1}
                  className="model-effort-stop"
                  style={{ left: `${p}%` }}
                  title={hintOf(m) ? `${m.label} · ${hintOf(m)}` : m.label}
                  aria-label={m.label}
                  aria-pressed={current}
                  onClick={() => onChange(m.value)}
                />
              </Fragment>
            );
          })}
          {idx >= 0 && <div className="model-effort-knob" style={{ left: `${pct}%` }} aria-hidden />}
        </div>
      </div>

      <div className="model-effort-labels" aria-hidden={false}>
        {levels.map((m, i) => {
          const active = m.value === value;
          const posStyle: React.CSSProperties =
            i === 0
              ? { left: "0%", transform: "translateX(0)" }
              : i === n - 1
                ? { left: "100%", transform: "translateX(-100%)" }
                : {
                    left: `calc(8px + (100% - 16px) * ${i / (n - 1)})`,
                    transform: "translateX(-50%)",
                  };
          return (
            <button
              key={m.value}
              type="button"
              tabIndex={-1}
              className={cn("model-effort-label", active && "is-active")}
              style={posStyle}
              title={hintOf(m) ? `${m.label} · ${hintOf(m)}` : m.label}
              onClick={() => onChange(m.value)}
            >
              {shortStopLabel(m, n)}
            </button>
          );
        })}
      </div>

      {activeHint && (
        <div className="mt-1.5 truncate text-[11px] text-content-subtle" title={activeHint}>
          {activeHint}
        </div>
      )}
    </div>
  );
}

export function ModelDropdown({
  layout = "pill",
  keepLabel = false,
  hideEffort = false,
  sessionId,
  controller,
}: {
  /** Presentation: pill segment ("pill") vs settings row ("row"). */
  layout?: "pill" | "row";
  /** Pill only: keep the model label visible when compact collapses
   *  other pill segments (tier 1 on desktop & mobile composer). */
  keepLabel?: boolean;
  /** Pill only: fold the `· effort` suffix while keeping the model name
   *  visible in tight widths. */
  hideEffort?: boolean;
  /** Session id for per-session Antigravity account scoping. */
  sessionId?: string;
  /** Controlled override (定时任务编辑弹窗): bind the picker to a LOCAL draft
   *  instead of the global composer slots — same popup, model values
   *  round-trip through `onPick` (customModelId, modelId). The effort slider
   *  is hidden here (the editor keeps its own standalone effort chip). */
  controller?: {
    providerId: string;
    model: string;
    customModelId: string | null;
    onPick: (customModelId: string | null, modelId: string) => void;
    /** Optional thinking-level binding: when provided, the merged effort
     *  slider inside the popup works identically to the main chat composer. */
    effort?: string;
    onEffortChange?: (effort: string) => void;
    /** Optional Antigravity account binding: when provided, switching or
     *  adding an account inside the popup updates the local draft without
     *  mutating any active chat session. */
    antigravityAccountId?: string | null;
    onAccountChange?: (accountId: string | null) => void;
    /** Optional monotonic counter to trigger the same shake + "请先选择模型"
     *  nudge as the main chat composer when saving with no model selected. */
    nudgePulse?: number;
    /** Allow showing Settings "管理模型 / 管理账号" links in full-page controlled
     *  hosts (e.g. Scheduled Tasks Center) while keeping modal dialogs clean. */
    allowManage?: boolean;
    disabled?: boolean;
  };
} = {}) {
  const stacked = layout === "row";
  // Stacked rows cascade their popup to the RIGHT of the list; on a
  // phone-class viewport there is no horizontal room for panel + popup side
  // by side, so it opens upward instead (the phone's vertical space is
  // plentiful). Chip mode always opens upward (composer-bottom anchor).
  const cascade = stacked && !useNarrowViewport();
  const { t } = useI18n();
  // While the popup (or the send-guard hint) is open the embedded browser
  // view is suppressed so the portaled popup stays visible/clickable over
  // the browser's rect in narrow/wide layouts. Declared after the state it
  // reads — hoisted hook order is stable because both states precede it on
  // every render.
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<"models" | "configs" | "accounts">("models");
  const [accountDialogOpen, setAccountDialogOpen] = useState(false);
  const [accountError, setAccountError] = useState<string | null>(null);
  const [switchingAccountId, setSwitchingAccountId] = useState<string | null>(null);
  const storeModel = useSessionStore((s) => s.model);
  const storeCustomModelId = useSessionStore((s) => s.customModelId);
  const customModels = useSessionStore((s) => s.customModels);
  const claudeCliConfig = useSessionStore((s) => s.claudeCliConfig);
  const claudeCliLoaded = useSessionStore((s) => s.claudeCliLoaded);
  const reloadClaudeCliConfig = useSessionStore((s) => s.reloadClaudeCliConfig);
  const activeClaudeProviderId = useSessionStore((s) => s.activeClaudeProviderId);
  const activeClaudeRole = useSessionStore((s) => s.activeClaudeRole);
  const storeSetCustomModel = useSessionStore((s) => s.setCustomModel);
  const storeSetModel = useSessionStore((s) => s.setModel);
  const setSettingsOpen = useSessionStore((s) => s.setSettingsOpen);
  const storeProviderId = useSessionStore((s) => s.providerId);
  const providers = useSessionStore((s) => s.providers);
  const providersLoaded = useSessionStore((s) => s.providersLoaded);
  const customModelsLoaded = useSessionStore((s) => s.customModelsLoaded);
  const piModelsLoaded = useSessionStore((s) => s.piModelsLoaded);
  const codexModelsLoaded = useSessionStore((s) => s.codexModelsLoaded);
  const opencodeModelsLoaded = useSessionStore((s) => s.opencodeModelsLoaded);
  const antigravityModelsLoaded = useSessionStore((s) => s.antigravityModelsLoaded);
  const antigravityModelsLoading = useSessionStore((s) => s.antigravityModelsLoading);
  const antigravityModelsError = useSessionStore((s) => s.antigravityModelsError);
  const piAvailableModels = useSessionStore((s) => s.piAvailableModels);
  const codexAvailableModels = useSessionStore((s) => s.codexAvailableModels);
  const opencodeAvailableModels = useSessionStore((s) => s.opencodeAvailableModels);
  const antigravityAvailableModels = useSessionStore((s) => s.antigravityAvailableModels);
  const antigravityModelsByAccount = useSessionStore((s) => s.antigravityModelsByAccount);
  const antigravityAccountsLoaded = useSessionStore((s) => s.antigravityAccountsLoaded);
  const ensureProviderModelsLoaded = useSessionStore((s) => s.ensureProviderModelsLoaded);
  const reloadOpencodeAvailableModels = useSessionStore((s) => s.reloadOpencodeAvailableModels);
  const reloadAntigravityAvailableModels = useSessionStore((s) => s.reloadAntigravityAvailableModels);
  const antigravityAccounts = useSessionStore((s) => s.antigravityAccounts);
  const storeAntigravityActiveAccountId = useSessionStore((s) =>
    resolveSessionAntigravityAccountId(s, sessionId),
  );
  const isControlledAgy = controller?.onAccountChange !== undefined;
  const antigravityActiveAccountId = isControlledAgy
    ? resolveEffectiveAntigravityAccountId({
        sessionAccountId: controller.antigravityAccountId,
        projectId: null,
        projectAccounts: {},
        activeAccountId: storeAntigravityActiveAccountId,
        accounts: antigravityAccounts,
        accountsLoaded: antigravityAccountsLoaded,
      })
    : storeAntigravityActiveAccountId;
  const antigravityModelsAccountId = useSessionStore((s) => s.antigravityModelsAccountId);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const isActiveSessionPane = !sessionId || sessionId === activeSessionId;
  const reloadAntigravityAccounts = useSessionStore((s) => s.reloadAntigravityAccounts);
  const selectAntigravityAccount = useSessionStore((s) => s.selectAntigravityAccount);
  const deleteAntigravityAccount = useSessionStore((s) => s.deleteAntigravityAccount);
  const piModelMaps = useSessionStore((s) => s.piModelMaps);
  const opencodeModelVariants = useSessionStore((s) => s.opencodeModelVariants);
  const antigravityModelVariants = useSessionStore((s) => s.antigravityModelVariants);
  const storeEffort = useSessionStore((s) => s.effort);
  const storeSetEffort = useSessionStore((s) => s.setEffort);
  // Local loading state for controlled Antigravity account fetches & manual retries
  const [controlledAgyLoading, setControlledAgyLoading] = useState(false);
  const [retryingOpencode, setRetryingOpencode] = useState(false);
  // Controlled override wins over the global slots; the pick callbacks route
  // back through onPick instead of mutating the session config.
  const model = controller ? controller.model : storeModel;
  const customModelId = controller ? controller.customModelId : storeCustomModelId;
  const providerId = controller ? controller.providerId : storeProviderId;
  const setCustomModel = (cfgId: string | null, modelId: string, role?: ClaudeMenuRoleKey | null): void => {
    if (controller) controller.onPick(cfgId, modelId);
    else storeSetCustomModel(cfgId, modelId, role);
  };
  const setModel = (modelId: string): void => {
    if (controller) controller.onPick(null, modelId);
    else storeSetModel(modelId);
  };

  const provider = providers.find((p) => p.id === providerId);
  const isPi = provider?.id === "pi-sdk";
  const isCodex = provider?.id === "codex-sdk";
  const isOpencode = provider?.id === "opencode-sdk";
  const isAntigravity = provider?.id === "antigravity-acp";
  const isClaude = provider?.id === "claude-sdk";

  // Per-account Antigravity surface: always read THIS pane/draft's bound
  // account from `antigravityModelsByAccount` first (falling back to the
  // active-session slot only when its accountId matches), so split panes,
  // keep-alive tabs, and controlled drafts never bleed models across accounts.
  const agyAccountEntry = isAntigravity
    ? antigravityModelsByAccount[antigravityActiveAccountId]
    : undefined;
  const effectiveAgyModels = isAntigravity
    ? (agyAccountEntry?.models ??
        (antigravityModelsAccountId === antigravityActiveAccountId
          ? antigravityAvailableModels
          : EMPTY_AGY_MODELS))
    : EMPTY_AGY_MODELS;
  const effectiveAgyVariants = isAntigravity
    ? (agyAccountEntry?.variants ??
        (antigravityModelsAccountId === antigravityActiveAccountId
          ? antigravityModelVariants
          : EMPTY_AGY_VARIANTS))
    : EMPTY_AGY_VARIANTS;
  const effectiveAgyError = isAntigravity
    ? (agyAccountEntry?.error ??
        (antigravityModelsAccountId === antigravityActiveAccountId
          ? antigravityModelsError
          : null))
    : null;
  const agyLoading =
    isAntigravity &&
    (controlledAgyLoading ||
      (antigravityModelsAccountId === antigravityActiveAccountId &&
        antigravityModelsLoading));
  const groupLoading =
    (isPi && !piModelsLoaded) ||
    (isCodex && !codexModelsLoaded) ||
    (isOpencode && (!opencodeModelsLoaded || retryingOpencode));
  const anyLoading = agyLoading || groupLoading;

  // Group-bearing providers drill between the group list and a group's model
  // list; builtin-only and Antigravity render a flat list with no header.
  const hasGroups = isClaude || isPi || isCodex || isOpencode;
  const flatModels = isAntigravity ? effectiveAgyModels : (provider?.capabilities.builtinModels ?? []);
  const builtinModels = flatModels;
  const supportsCustomEndpoint = provider?.capabilities.supportsCustomEndpoint ?? false;

  // Trigger on-demand provider model discovery whenever this dropdown is bound
  // to a provider whose models haven't been loaded yet (critical for controlled
  // hosts like scheduled tasks, which switch providers without calling global
  // `sessionStore.setProvider`).
  useEffect(() => {
    if (isPi && !piModelsLoaded) {
      void ensureProviderModelsLoaded("pi-sdk");
    } else if (isCodex && !codexModelsLoaded) {
      void ensureProviderModelsLoaded("codex-sdk");
    } else if (isOpencode && !opencodeModelsLoaded) {
      void ensureProviderModelsLoaded("opencode-sdk");
    } else if (isAntigravity) {
      if (!antigravityAccountsLoaded) {
        void reloadAntigravityAccounts();
      }
      const hasEntry = agyAccountEntry !== undefined;
      if (isControlledAgy) {
        if (!hasEntry && antigravityModelsAccountId !== antigravityActiveAccountId) {
          let cancelled = false;
          setControlledAgyLoading(true);
          void reloadAntigravityAvailableModels(false, antigravityActiveAccountId).finally(() => {
            if (!cancelled) setControlledAgyLoading(false);
          });
          return () => {
            cancelled = true;
          };
        }
        if (!hasEntry && !antigravityModelsLoaded) {
          void ensureProviderModelsLoaded("antigravity-acp", antigravityActiveAccountId);
        }
      } else if (
        isActiveSessionPane &&
        (!hasEntry || !antigravityModelsLoaded || antigravityModelsAccountId !== antigravityActiveAccountId)
      ) {
        void ensureProviderModelsLoaded("antigravity-acp", antigravityActiveAccountId);
      }
    }
    return undefined;
  }, [
    isPi,
    isCodex,
    isOpencode,
    isAntigravity,
    isControlledAgy,
    isActiveSessionPane,
    piModelsLoaded,
    codexModelsLoaded,
    opencodeModelsLoaded,
    antigravityAccountsLoaded,
    antigravityModelsLoaded,
    antigravityModelsAccountId,
    antigravityActiveAccountId,
    agyAccountEntry,
    ensureProviderModelsLoaded,
    reloadAntigravityAccounts,
    reloadAntigravityAvailableModels,
  ]);

  // The provider's model surface normalized into groups (see NormGroup).
  // Claude maps one group per custom config; pi/codex/opencode bucket their
  // dynamic lists by supplier, order of first appearance.
  const groups: NormGroup[] = useMemo(() => {
    if (isClaude) {
      if (!supportsCustomEndpoint) return [];
      const out: NormGroup[] = customModels.map((m) => {
        const roleModels: NormModel[] = [];
        for (const r of CLAUDE_MENU_ROLES) {
          const rawId = m.tierModels?.[r.key];
          const bareId = rawId ? strip1mSuffix(rawId) : "";
          if (!bareId) continue;
          const meta = m.tierModels?.roleMeta?.[r.key];
          const entry = m.models.find((e) => e.id === bareId);
          const displayName = meta?.displayName?.trim() ?? entry?.displayName?.trim() ?? "";
          const supports1m =
            meta?.supports1m !== undefined ? meta.supports1m : Boolean(entry?.supports1m);
          const label = displayName || bareId;
          roleModels.push({
            id: bareId,
            label,
            hint: label !== bareId ? bareId : undefined,
            role: r.key,
            roleLabel: r.label,
            badges: supports1m ? [{ text: "1M", tone: "accent" }] : [],
          });
        }
        const models: NormModel[] =
          roleModels.length > 0
            ? roleModels
            : m.models
                .filter((e) => e.id.trim())
                .map((e) => {
                  const label = e.displayName?.trim() || e.id;
                  return {
                    id: e.id,
                    label,
                    hint: label !== e.id ? e.id : undefined,
                    badges: e.supports1m ? ([{ text: "1M", tone: "accent" }] as NormBadge[]) : [],
                  };
                });
        return {
          key: m.id,
          name: m.name,
          host: hostOf(m.baseUrl),
          rowTitle: `${m.baseUrl}\ntoken: ${m.authTokenMasked} (${m.authMode === "api_key" ? "x-api-key" : "Bearer"})`,
          models,
        };
      });
      if (claudeCliConfig && claudeCliConfig.models.length > 0) {
        out.push({
          key: CLAUDE_CLI_CONFIG_ID,
          name: "Claude CLI",
          host: claudeCliConfig.host ?? claudeCliConfig.sourceLabel,
          rowTitle: claudeCliConfig.host
            ? `${claudeCliConfig.sourceLabel} (${claudeCliConfig.host})`
            : claudeCliConfig.sourceLabel,
          models: claudeCliConfig.models.map((e) => {
            const isCliDefault = e.id === CLAUDE_CLI_DEFAULT_MODEL;
            const label = isCliDefault
              ? t("chat.model.cliDefault")
              : (e.displayName?.trim() || e.id);
            const hint = isCliDefault
              ? claudeCliConfig.sourceLabel
              : (label !== e.id ? e.id : undefined);
            return {
              id: e.id,
              label,
              hint,
              badges: e.supports1m ? [{ text: "1M", tone: "accent" }] : [],
            };
          }),
        });
      }
      return out;
    }
    const list = isPi
      ? piAvailableModels
      : isCodex
        ? codexAvailableModels
        : isOpencode
          ? opencodeAvailableModels
          : [];
    const out: NormGroup[] = [];
    for (const b of list) {
      const supplier = b.supplier ?? b.id.split("/")[0] ?? b.id;
      let g = out.find((x) => x.key === supplier);
      if (!g) {
        g = { key: supplier, name: supplier, models: [] };
        out.push(g);
      }
      const badges: NormBadge[] = [];
      // OpenCode-only affordance; `in` narrows the BuiltinModelOption union
      // member (only OpenCodeModelOption carries `free`).
      if (isOpencode && "free" in b && b.free) badges.push({ text: t("chat.model.free"), tone: "success" });
      // pi's projection marks context-window entries with a hint; the old
      // submenu rendered it as the "1M" pill verbatim.
      if (b.hint) badges.push({ text: isPi ? "1M" : b.hint, tone: "accent" });
      g.models.push({ id: b.id, label: b.label, badges });
    }
    return out;
  }, [
    isClaude,
    isPi,
    isCodex,
    isOpencode,
    supportsCustomEndpoint,
    customModels,
    claudeCliConfig,
    piAvailableModels,
    codexAvailableModels,
    opencodeAvailableModels,
    t,
  ]);

  // The group the current selection belongs to. claude: the bound config
  // (stale bindings — config deleted — resolve to nothing, like the chip
  // label). pi/codex/opencode: the supplier of the selected model ref.
  const activeGroup = useMemo((): NormGroup | undefined => {
    if (isClaude) {
      return customModelId ? groups.find((g) => g.key === customModelId) : undefined;
    }
    if (isPi || isCodex || isOpencode) {
      const list = isPi
        ? piAvailableModels
        : isCodex
          ? codexAvailableModels
          : opencodeAvailableModels;
      const entry = list.find((b) => b.id === model);
      if (!entry) return undefined;
      const supplier = entry.supplier ?? entry.id.split("/")[0] ?? entry.id;
      return groups.find((g) => g.key === supplier);
    }
    return undefined;
  }, [
    isClaude,
    isPi,
    isCodex,
    isOpencode,
    customModelId,
    model,
    groups,
    piAvailableModels,
    codexAvailableModels,
    opencodeAvailableModels,
  ]);

  // The group whose model list the models view renders: the active one, or —
  // when nothing is picked yet but exactly one group exists (the common
  // single-endpoint setup) — that one, so first-time users see models
  // directly instead of a single-row config list.
  const listGroup =
    activeGroup ??
    (isClaude && activeClaudeProviderId
      ? groups.find((g) => g.key === activeClaudeProviderId)
      : undefined) ??
    (groups.length === 1 ? groups[0] : undefined);
  // If a grouped provider's models finish loading while the popup is open and
  // no single group can be implied (2+ suppliers and no model picked yet),
  // automatically flip from the empty "models" view to the "configs" supplier list.
  useEffect(() => {
    if (open && hasGroups && view === "models" && !listGroup && groups.length > 0) {
      setView("configs");
    }
  }, [open, hasGroups, view, listGroup, groups.length]);

  const refreshAgyModels = async (force: boolean, accountId: string): Promise<void> => {
    if (isControlledAgy) {
      setControlledAgyLoading(true);
      try {
        await reloadAntigravityAvailableModels(force, accountId);
      } finally {
        setControlledAgyLoading(false);
      }
      return;
    }
    await reloadAntigravityAvailableModels(force, accountId);
  };

  const retryOpencodeModels = async (): Promise<void> => {
    if (retryingOpencode) return;
    setRetryingOpencode(true);
    try {
      await reloadOpencodeAvailableModels();
    } finally {
      setRetryingOpencode(false);
    }
  };

  // Opening resets the view: straight to models when a group is (or can be)
  // implied, the config list first otherwise. Builtin-only providers (no
  // group concept) always land on the flat models view.
  const handleOpenChange = (o: boolean): void => {
    setOpen(o);
    if (o) {
      setAccountError(null);
      setView(!hasGroups || listGroup || groups.length === 0 ? "models" : "configs");
      if (isClaude) {
        void reloadClaudeCliConfig();
      } else if (isPi && !piModelsLoaded) {
        void ensureProviderModelsLoaded("pi-sdk");
      } else if (isCodex && !codexModelsLoaded) {
        void ensureProviderModelsLoaded("codex-sdk");
      } else if (isOpencode) {
        if (!opencodeModelsLoaded) {
          void ensureProviderModelsLoaded("opencode-sdk");
        } else if (opencodeAvailableModels.length === 0) {
          void retryOpencodeModels();
        }
      } else if (isAntigravity) {
        void reloadAntigravityAccounts();
        const needsFetch = !agyAccountEntry || agyAccountEntry.models.length === 0;
        if (needsFetch && !agyLoading) {
          void refreshAgyModels(false, antigravityActiveAccountId);
        }
      }
    }
  };

  const activeAgyAccount = useMemo(
    () =>
      antigravityAccounts.find((a) => a.id === antigravityActiveAccountId) ??
      antigravityAccounts[0],
    [antigravityAccounts, antigravityActiveAccountId],
  );

  const agyMethodBadge = (method: AntigravityAuthMethod): string => {
    switch (method) {
      case "default":
        return t("chat.agyAccount.methodDefault");
      case "oauth-personal":
        return t("chat.agyAccount.methodGoogle");
      case "gemini-api-key":
        return t("chat.agyAccount.methodApiKey");
      case "agent-platform":
        return t("chat.agyAccount.methodGcp");
    }
  };

  const handleSelectAgyAccount = async (accountId: string): Promise<void> => {
    if (switchingAccountId) return;
    const cachedForAccount = antigravityModelsByAccount[accountId];
    if (
      accountId === antigravityActiveAccountId &&
      effectiveAgyModels.length > 0 &&
      !agyLoading
    ) {
      setView("models");
      return;
    }
    setAccountError(null);
    setSwitchingAccountId(accountId);
    try {
      if (controller?.onAccountChange) {
        const accountChanged = accountId !== antigravityActiveAccountId;
        controller.onAccountChange(accountId);
        setView("models");
        if (accountChanged) {
          void useAntigravityUsageStore.getState().refresh(accountId, { force: true });
        }
        if (!cachedForAccount || cachedForAccount.models.length === 0 || cachedForAccount.error) {
          await refreshAgyModels(false, accountId);
        }
        return;
      }
      const res = await selectAntigravityAccount(accountId, sessionId);
      if (!res.ok) {
        setAccountError(res.error ?? "Switch failed");
        return;
      }
      setView("models");
    } finally {
      setSwitchingAccountId(null);
    }
  };

  const handleDeleteAgyAccount = async (e: React.MouseEvent, accountId: string): Promise<void> => {
    e.stopPropagation();
    e.preventDefault();
    setAccountError(null);
    const res = await deleteAntigravityAccount(accountId);
    if (!res.ok) {
      setAccountError(res.error ?? "Delete failed");
    }
  };

  // Thinking ladder for the CURRENT binding — the exact chain the standalone
  // effort chip resolves (provider capabilities filtered by the model's
  // thinking declaration / pi map / opencode variants). Controlled mode has
  // no effort binding → no ladder, no slider.
  const hasControlledEffort = Boolean(controller?.onEffortChange);
  const levels =
    controller && !hasControlledEffort
      ? undefined
      : resolveEffortLevels({
          providerLevels: provider?.capabilities.thinkingLevels,
          customModels,
          customModelId,
          model,
          providerId,
          piModelMaps,
          opencodeModelVariants,
          antigravityModelVariants: effectiveAgyVariants,
        });
  const setEffort = controller ? controller.onEffortChange : storeSetEffort;
  const effort = controller ? (controller.effort ?? "") : storeEffort;

  // Chip label: resolve the current `model` against the ACTIVE provider's
  // model surface only. Model ids are per-provider (claude uses gateway model
  // ids like "deepseek-v4-pro"; pi uses "provider/modelId" strings), so a
  // leftover value from another provider must never leak into the label.
  //   - custom config  → only when this provider supports custom endpoints
  //   - dynamic lists  → resolved from pi/codex/opencode available models
  //   - built-in alias → from the provider's capabilities.builtinModels
  //   - fallback       → "选择模型" — claude and pi have NO default model;
  //                      an unresolved id means nothing is picked, and the
  //                      send guard blocks the turn until one is chosen
  const activeCustom = supportsCustomEndpoint
    ? customModels.find((m) => m.id === customModelId)
    : undefined;
  const activeCliGroup =
    supportsCustomEndpoint && isClaude && customModelId === CLAUDE_CLI_CONFIG_ID
      ? claudeCliConfig
      : null;
  const activeCliEntry = activeCliGroup?.models.find((e) => e.id === model);
  const activeEntry = activeCustom?.models.find((e) => e.id === model);
  const activeClaudeMenuRole = useMemo((): ClaudeMenuRoleKey | undefined => {
    if (!activeCustom?.tierModels || !model || model === "default") return undefined;
    const matchRole = (raw: string | undefined): boolean =>
      raw ? strip1mSuffix(raw) === model : false;
    if (activeClaudeRole && matchRole(activeCustom.tierModels[activeClaudeRole])) {
      return activeClaudeRole;
    }
    return CLAUDE_MENU_ROLES.find((r) => matchRole(activeCustom.tierModels?.[r.key]))?.key;
  }, [activeCustom, model, activeClaudeRole]);
  const activeRoleDisplayName = activeClaudeMenuRole
    ? activeCustom?.tierModels?.roleMeta?.[activeClaudeMenuRole]?.displayName?.trim()
    : undefined;
  const builtin = !hasGroups ? builtinModels.find((b) => b.id === model) : undefined;
  const piModel = isPi ? piAvailableModels.find((b) => b.id === model) : undefined;
  const codexModel = isCodex ? codexAvailableModels.find((b) => b.id === model) : undefined;
  const opencodeModel = isOpencode ? opencodeAvailableModels.find((b) => b.id === model) : undefined;
  const hasRawControlledModel = Boolean(controller && model && model !== "default");
  const hasAnySelectableModel = hasGroups
    ? groups.some((g) => g.models.length > 0)
    : builtinModels.some((b) => b.id !== "default");
  const providerModelsLoaded = isClaude
    ? customModelsLoaded && claudeCliLoaded
    : isPi
      ? piModelsLoaded
      : isCodex
        ? codexModelsLoaded
        : isOpencode
          ? opencodeModelsLoaded
          : isAntigravity
            ? antigravityModelsLoaded
            : providersLoaded;
  const noConfiguredModels = providerModelsLoaded && !hasAnySelectableModel;
  const unselectedLabel = noConfiguredModels
    ? t("chat.model.unconfigured")
    : t("chat.model.unselected");
  const unselected =
    !anyLoading &&
    !(activeCustom
      ? (activeClaudeMenuRole ? true : activeEntry)
      : activeCliGroup
        ? Boolean(activeCliEntry)
        : piModel ?? codexModel ?? opencodeModel ?? builtin) &&
    !hasRawControlledModel;
  const cliEntryLabel = activeCliEntry
    ? activeCliEntry.id === CLAUDE_CLI_DEFAULT_MODEL
      ? t("chat.model.cliDefault")
      : (activeCliEntry.displayName?.trim() || activeCliEntry.id)
    : undefined;
  const chipLabel = anyLoading
    ? t("chat.agyAccount.loadingModelsShort")
    : activeCustom
      ? (activeRoleDisplayName || activeEntry?.displayName?.trim() || (activeClaudeMenuRole ? model : activeEntry?.id) || (hasRawControlledModel ? model : unselectedLabel))
      : activeCliGroup
        ? (cliEntryLabel || (hasRawControlledModel ? (model === CLAUDE_CLI_DEFAULT_MODEL ? t("chat.model.cliDefault") : model) : unselectedLabel))
        : piModel?.label ?? codexModel?.label ?? opencodeModel?.label ?? builtin?.label ?? (hasRawControlledModel ? model : unselectedLabel);

  const activeLevel = levels?.find((l) => l.value === effort);
  const effortLabel = activeLevel?.label ?? effort;
  const fullHintOf = (m: ThinkingLevelOption): string => {
    const key = EFFORT_HINT_KEYS[`${providerId}:${m.value}`] ?? EFFORT_HINT_KEYS[m.value];
    return key ? t(key, { provider: provider?.displayName ?? "" }) : (m.hint ?? "");
  };
  const sliderLevels = levels && levels.length >= 2 ? levels : undefined;
  const showEffort = !anyLoading && (!controller || hasControlledEffort) && !!levels?.length && !unselected;

  // Send-time "no model picked" guard: the store bumps `modelGuardPulse`
  // instead of firing a global toast, and the chip answers in place — a short
  // shake plus a small floating "请先选择模型" hint right above it (portal, so
  // the composer card's overflow-hidden can't clip it). Controlled hosts can
  // pass `controller.nudgePulse` for the exact same guard feedback.
  const storeGuardPulse = useSessionStore((s) => s.modelGuardPulse);
  const modelGuardPulse = controller ? (controller.nudgePulse ?? 0) : storeGuardPulse;
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const [nudge, setNudge] = useState(false);
  const [hint, setHint] = useState<{ x: number; y: number } | null>(null);
  useEffect(() => {
    if (!modelGuardPulse) return;
    const rect = triggerRef.current?.getBoundingClientRect();
    // A hidden instance (popup host not mounted — the row layout only
    // exists while the toggle popup is open) has no anchor.
    if (!rect || rect.width === 0) return;
    setNudge(true);
    // Center the bubble on the chip, clamped so the text can't leave the
    // viewport edges.
    const x = Math.min(Math.max(rect.left + rect.width / 2, 80), window.innerWidth - 80);
    setHint({ x, y: rect.top });
    const stopNudge = window.setTimeout(() => setNudge(false), 420);
    const hideHint = window.setTimeout(() => setHint(null), 2400);
    return () => {
      window.clearTimeout(stopNudge);
      window.clearTimeout(hideHint);
    };
  }, [modelGuardPulse]);
  // A pick resolves the complaint — drop the nudge/bubble immediately instead
  // of letting the bubble linger out its timeout next to a now-valid label.
  useEffect(() => {
    if (!unselected) {
      setNudge(false);
      setHint(null);
    }
  }, [unselected]);
  // Suppression covers the popup AND the hint bubble (both portal above the
  // DOM) — but only when one of them actually reaches the browser's rect;
  // unmounted popups' refs measure null and are skipped (see
  // useSuppressBrowserView). One popup now: the drill-down swaps content in
  // place, there are no nested submenus to suppress.
  const popupRef = useRef<HTMLDivElement>(null);
  const hintRef = useRef<HTMLDivElement>(null);
  useSuppressBrowserView(open || hint !== null, [popupRef, hintRef]);

  // Group / model picks. Group pick = select the group's first model (the
  // models view opens on it immediately, one click re-picks if wanted).
  // Both keep the popup open — choosing a model and its effort is one
  // interaction now.
  const pickGroup = (g: NormGroup): void => {
    if (g.models.length === 0) return;
    if (isClaude) {
      if (g.key === CLAUDE_CLI_CONFIG_ID) {
        const preferredId = claudeCliConfig?.defaultModel;
        const target = (preferredId ? g.models.find((m) => m.id === preferredId) : undefined) ?? g.models[0];
        setCustomModel(CLAUDE_CLI_CONFIG_ID, target.id, null);
      } else {
        const cfg = customModels.find((m) => m.id === g.key);
        const preferredId = cfg?.tierModels?.defaultModel?.trim();
        const target = (preferredId ? g.models.find((m) => m.id === preferredId) : undefined) ?? g.models[0];
        setCustomModel(g.key, target.id, target.role ?? null);
      }
    } else {
      setModel(g.models[0].id);
    }
    setView("models");
  };
  const pickModel = (g: NormGroup, m: NormModel): void => {
    if (isClaude) setCustomModel(g.key, m.id, m.role ?? null);
    else setModel(m.id);
  };

  // "管理模型" lands on the unified model-config settings section. claude
  // (custom endpoints), pi (models.json providers), codex (Responses-API
  // providers) and opencode live on the same "custom-models" page,
  // distinguished by a type badge in its left list.
  const manageTarget: string | null =
    isPi || isClaude || isCodex || isOpencode
      ? "custom-models"
      : isAntigravity
        ? "custom-models:gemini"
        : null;

  const rowCls = (active: boolean) =>
    cn(
      "mx-1.5 flex w-[calc(100%-0.75rem)] items-center justify-between gap-2 rounded-lg border border-transparent px-2.5 py-2 text-left text-[12.5px] outline-none select-none transition-colors duration-100",
      active
        ? "border-accent/35 bg-accent/10 font-medium text-accent-strong"
        : "text-content-muted data-[highlighted]:bg-surface-muted/80 data-[highlighted]:text-content",
    );

  return (
    <>
      <Menu.Root open={controller?.disabled ? false : open} onOpenChange={(next) => !controller?.disabled && handleOpenChange(next)}>
        <Menu.Trigger
          disabled={controller?.disabled}
          className={cn(
            stacked
              ? "flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-[13px] outline-none select-none transition-colors duration-100 text-content-muted hover:bg-surface-muted hover:text-content"
              : cn("composer-minipill-seg composer-minipill-model-seg", keepLabel && "composer-minipill-keep-label"),
            // Nothing picked yet: nudge with the accent tone so the composer
            // visibly asks for a choice instead of reading as "auto". Inline
            // on the pill segment — its unlayered CSS color beats Tailwind.
            unselected && !stacked && "text-accent",
            // Blocked-send pulse from the store guard (see the effect above).
            nudge && "model-chip-nudge",
          )}
          style={!stacked && unselected ? { color: "rgb(var(--accent))" } : undefined}
          ref={triggerRef}
          title={
            unselected && noConfiguredModels
              ? t("chat.model.notConfigured")
              : !anyLoading && !unselected
                ? showEffort
                  ? `${chipLabel} · ${effortLabel}`
                  : chipLabel
                : t("chat.model.selectTitle")
          }
        >
          {stacked ? (
            <>
              <span className="flex min-w-0 items-center gap-2">
                {anyLoading ? (
                  <IconLoader2 size={14} className="shrink-0 animate-spin opacity-80" />
                ) : (
                  <IconCpu size={14} className="shrink-0 opacity-80" />
                )}
                <span className="shrink-0 font-medium text-content">{t("chat.model.rowLabel")}</span>
              </span>
              <span className="flex min-w-0 items-center gap-1">
                <span className={cn("min-w-0 truncate text-xs", unselected ? "text-accent" : "text-content-muted")}>
                  {showEffort ? `${chipLabel} · ${effortLabel}` : chipLabel}
                </span>
                <IconChevronRight size={12} className="shrink-0 opacity-60" />
              </span>
            </>
          ) : (
            <>
              {anyLoading ? (
                <IconLoader2 size={13} className="shrink-0 animate-spin opacity-80" />
              ) : !unselected && modelInitial(chipLabel) ? (
                <ModelAvatar
                  model={chipLabel}
                  decorative
                  className="h-[15px] w-[15px] rounded-[4px] text-[9.5px]"
                />
              ) : (
                <IconCpu size={13} className="shrink-0 opacity-80" />
              )}
              <span className="composer-lblwrap">
                <span className={cn("flex min-w-0 items-center", keepLabel ? "max-w-full" : "max-w-[160px]")}>
                  <span className="composer-model-name truncate">{chipLabel}</span>
                  {showEffort && (
                    <span
                      className="composer-effort-wrap"
                      data-hide={hideEffort ? "1" : "0"}
                    >
                      <span className="inline-flex items-center gap-1 pl-1">
                        <span className="shrink-0 text-content-subtle">·</span>
                        <span className="shrink-0 font-semibold">{effortLabel}</span>
                      </span>
                    </span>
                  )}
                </span>
              </span>
            </>
          )}
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Positioner
            side={cascade ? "right" : "top"}
            align="start"
            sideOffset={cascade ? 6 : 0}
            collisionPadding={{ top: 12, right: 8, bottom: 12, left: 8 }}
            className="z-50"
          >
            <Menu.Popup
              ref={popupRef}
              className={cn(
                "z-50 flex max-h-[min(var(--available-height,calc(100dvh-24px)),calc(100dvh-env(safe-area-inset-top,0px)-24px))] w-[316px] max-w-[calc(100vw-16px)] flex-col overflow-hidden rounded-2xl border border-edge bg-surface py-1.5 shadow-2xl",
                cascade ? "origin-top-left" : "origin-bottom-left",
                "data-[ending-style]:scale-95 data-[ending-style]:opacity-0",
                "data-[starting-style]:scale-95 data-[starting-style]:opacity-0",
                "transition-[transform,opacity] duration-100",
              )}
            >
              {/* ── models view: group header + flat model list + effort ── */}
              {view === "models" && (
                <>
                  {/* Antigravity account switcher bar at top of model picker */}
                  {isAntigravity && (!controller || Boolean(controller.onAccountChange)) && (
                    <div className="shrink-0">
                      <div className="px-1 pt-0.5">
                        <button
                          type="button"
                          onClick={() => setView("accounts")}
                          title={t("chat.agyAccount.switchHint")}
                          className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left outline-none select-none transition-colors duration-100 hover:bg-surface-muted"
                        >
                          <span
                            className="model-group-avatar"
                            style={{ background: avatarColor(activeAgyAccount?.id ?? "default") }}
                            aria-hidden
                          >
                            {activeAgyAccount?.method === "default" ? (
                              <IconUser size={12} />
                            ) : (
                              initialOf(activeAgyAccount?.name ?? "A")
                            )}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="flex items-center gap-1.5">
                              <span className="truncate text-[13px] font-semibold text-content">
                                {activeAgyAccount?.method === "default"
                                  ? t("chat.agyAccount.defaultName")
                                  : (activeAgyAccount?.name ?? t("chat.agyAccount.defaultName"))}
                              </span>
                              <span className="shrink-0 rounded bg-surface-muted px-1.5 py-0.5 text-[10px] font-medium text-content-subtle">
                                {agyMethodBadge(activeAgyAccount?.method ?? "default")}
                              </span>
                            </span>
                            {activeAgyAccount?.hint && (
                              <span className="block truncate text-[11px] text-content-subtle">
                                {activeAgyAccount.hint}
                              </span>
                            )}
                          </span>
                          <IconChevronRight size={13} className="shrink-0 opacity-60" />
                        </button>
                      </div>
                      <div className="my-1 border-t border-edge/60" />
                    </div>
                  )}
                  {/* Antigravity model loading skeleton — hides previous account's models during switch */}
                  {!hasGroups && agyLoading && (
                    <div className="shrink-0 px-3 py-3">
                      <div className="flex items-center gap-2 text-xs text-content-muted">
                        <IconLoader2 size={14} className="shrink-0 animate-spin text-accent" />
                        <span>{t("chat.agyAccount.loadingModels")}</span>
                      </div>
                      <div className="mt-2.5 space-y-1.5">
                        <div className="h-7 w-full animate-pulse rounded-lg bg-surface-muted/70" />
                        <div className="h-7 w-4/5 animate-pulse rounded-lg bg-surface-muted/50" />
                      </div>
                    </div>
                  )}
                  {/* Built-in aliases (provider-declared, no group concept).
                      Claude/Pi/Codex/OpenCode all use the grouped surface
                      instead; future providers that declare builtinModels
                      surface them here. */}
                  {!hasGroups && !agyLoading && builtinModels.length > 0 && (
                    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain">
                      <div className="shrink-0 flex items-center justify-between px-3 py-1">
                        <span className="text-xs uppercase tracking-wide text-content-subtle">
                          {isAntigravity ? t("chat.model.list") : t("chat.model.builtin")}
                        </span>
                        {isAntigravity && (
                          <button
                            type="button"
                            onClick={() => void refreshAgyModels(true, antigravityActiveAccountId)}
                            disabled={agyLoading}
                            title={t("chat.agyAccount.refreshModels")}
                            aria-label={t("chat.agyAccount.refreshModels")}
                            className="inline-flex h-5 w-5 items-center justify-center rounded text-content-subtle transition-colors hover:bg-surface-hover hover:text-content disabled:opacity-50"
                          >
                            <IconRefresh size={12} className={cn(agyLoading && "animate-spin")} />
                          </button>
                        )}
                      </div>
                      <div
                        className={cn(
                          "min-h-0 flex-1 overflow-y-auto pb-1",
                          builtinModels.length >= 3 && "min-h-[108px]",
                        )}
                      >
                        {builtinModels.map((b) => {
                          const active = !activeCustom && model === b.id;
                          return (
                            <Menu.Item
                              key={b.id}
                              closeOnClick={false}
                              onClick={() => setModel(b.id)}
                              className={rowCls(active)}
                            >
                              <span className="flex min-w-0 items-baseline gap-2">
                                <span className="font-medium">{b.label}</span>
                                {b.hint && <span className="truncate text-xs text-content-subtle">{b.hint}</span>}
                              </span>
                              {active && <IconCheck size={14} className="shrink-0" />}
                            </Menu.Item>
                          );
                        })}
                      </div>
                      {sliderLevels && setEffort && (
                        <div className="shrink-0">
                          <EffortSection
                            title={t("chat.effort.section")}
                            levels={sliderLevels}
                            value={effort}
                            effortLabel={effortLabel}
                            onChange={(v) => setEffort(v)}
                            hintOf={fullHintOf}
                          />
                        </div>
                      )}
                    </div>
                  )}

                  {/* Group header: avatar + config/supplier name; click
                      drills to the config list. Hidden for builtin-only
                      providers (nothing to drill into). */}
                  {hasGroups && listGroup && (
                    <>
                      <div className="shrink-0">
                        <div className="px-1 pt-0.5">
                          <button
                            type="button"
                            onClick={() => setView("configs")}
                            title={listGroup.rowTitle ?? listGroup.name}
                            className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left outline-none select-none transition-colors duration-100 hover:bg-surface-muted data-[focus-visible]:outline data-[focus-visible]:outline-2 data-[focus-visible]:outline-accent/60"
                          >
                            <span
                              className="model-group-avatar"
                              style={{ background: avatarColor(listGroup.key) }}
                              aria-hidden
                            >
                              {initialOf(listGroup.name)}
                            </span>
                            <span className="truncate text-[13px] font-semibold text-content">
                              {listGroup.name}
                            </span>
                            {listGroup.host && (
                              <span className="min-w-0 truncate text-[11px] text-content-subtle">
                                {listGroup.host}
                              </span>
                            )}
                            <IconChevronRight size={13} className="ml-auto shrink-0 opacity-60" />
                          </button>
                        </div>
                        <div className="my-1 border-t border-edge/60" />
                      </div>
                      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain">
                        <div className="shrink-0 flex items-center justify-between px-3 py-1">
                          <span className="text-xs uppercase tracking-wide text-content-subtle">
                            {t("chat.model.list")}
                          </span>
                          <span className="text-xs text-content-subtle">{listGroup.models.length}</span>
                        </div>
                        {listGroup.models.length > 0 ? (
                          <div
                            className={cn(
                              "min-h-0 flex-1 overflow-y-auto",
                              listGroup.models.length >= 3 && "min-h-[108px]",
                            )}
                          >
                            {(() => {
                              const isBoundGroup = isClaude && customModelId === listGroup.key;
                              const activeRoleMatch =
                                isBoundGroup && activeClaudeRole
                                  ? listGroup.models.find((item) => item.role === activeClaudeRole && item.id === model)
                                  : undefined;
                              const activeFallbackMatch = isBoundGroup
                                ? listGroup.models.find((item) => item.id === model)
                                : undefined;
                              return listGroup.models.map((m) => {
                                const active = isClaude
                                  ? isBoundGroup &&
                                    (activeRoleMatch
                                      ? m.role === activeRoleMatch.role && m.id === activeRoleMatch.id
                                      : activeFallbackMatch
                                        ? m === activeFallbackMatch
                                        : false)
                                  : model === m.id;
                                return (
                                  <Menu.Item
                                    key={m.role ? `${m.role}:${m.id}` : m.id}
                                    closeOnClick={false}
                                    onClick={() => pickModel(listGroup, m)}
                                    className={rowCls(active)}
                                  >
                                    <span className="flex min-w-0 items-center gap-2">
                                      {m.roleLabel && (
                                        <span className="shrink-0 rounded bg-surface-muted px-1.5 py-0.5 text-[10px] font-medium text-content-subtle">
                                          {m.roleLabel}
                                        </span>
                                      )}
                                      <span className="truncate">{m.label}</span>
                                      {m.hint && (
                                        <span className="truncate text-[11px] text-content-subtle">
                                          {m.hint}
                                        </span>
                                      )}
                                      {m.badges.map((b) => (
                                        <span
                                          key={b.text}
                                          className={cn("shrink-0 rounded px-1 text-[10px]", BADGE_TONE[b.tone])}
                                        >
                                          {b.text}
                                        </span>
                                      ))}
                                    </span>
                                    {active && <IconCheck size={14} className="shrink-0" />}
                                  </Menu.Item>
                                );
                              });
                            })()}
                          </div>
                        ) : (
                          <div className="shrink-0 px-3 py-2 text-[13px] text-content-subtle">
                            {t("chat.model.noneAvailable")}
                          </div>
                        )}

                        {/* Thinking ladder for the current binding — hidden
                            entirely when the model declares no controllable
                            effort (resolveEffortLevels → [] / undefined) or a
                            single fixed stop. */}
                        {sliderLevels && setEffort && (
                          <div className="shrink-0">
                            <EffortSection
                              title={t("chat.effort.section")}
                              levels={sliderLevels}
                              value={effort}
                              effortLabel={effortLabel}
                              onChange={(v) => setEffort(v)}
                              hintOf={fullHintOf}
                            />
                          </div>
                        )}
                      </div>
                    </>
                  )}

                  {/* Loading skeleton for lazy-loaded grouped providers (OpenCode / Pi / Codex) */}
                  {hasGroups && !listGroup && groupLoading && (
                    <div className="shrink-0 px-3 py-3">
                      <div className="flex items-center gap-2 text-xs text-content-muted">
                        <IconLoader2 size={14} className="shrink-0 animate-spin text-accent" />
                        <span>{t("chat.agyAccount.loadingModels")}</span>
                      </div>
                      <div className="mt-2.5 space-y-1.5">
                        <div className="h-7 w-full animate-pulse rounded-lg bg-surface-muted/70" />
                        <div className="h-7 w-4/5 animate-pulse rounded-lg bg-surface-muted/50" />
                      </div>
                    </div>
                  )}
                  {/* Empty states. Claude/Pi/Codex with no configs nudge toward
                      configuration; OpenCode offers a retry button in case the
                      embedded server was still starting. */}
                  {hasGroups && !listGroup && !groupLoading && (
                    isOpencode ? (
                      <div className="shrink-0 space-y-2 px-3 py-2.5">
                        <div className="text-xs text-content-subtle">
                          {t("chat.model.noneAvailable")}
                        </div>
                        <button
                          type="button"
                          onClick={() => void retryOpencodeModels()}
                          className="inline-flex items-center gap-1.5 rounded-md border border-edge bg-surface-muted/60 px-2.5 py-1 text-xs font-medium text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
                        >
                          <IconRefresh size={12} />
                          <span>{t("chat.agyAccount.retryModels")}</span>
                        </button>
                      </div>
                    ) : (
                      <div className="shrink-0 px-3 py-2 text-[13px] text-content-subtle">
                        {isClaude || isPi || isCodex
                          ? t("chat.model.notConfigured")
                          : t("chat.model.noneAvailable")}
                      </div>
                    )
                  )}
                  {!hasGroups && !agyLoading && builtinModels.length === 0 && (
                    isAntigravity ? (
                      <div className="shrink-0 space-y-2 px-3 py-2.5">
                        <div className="text-xs text-content-subtle">
                          {effectiveAgyError || t("chat.model.noneAvailable")}
                        </div>
                        <button
                          type="button"
                          onClick={() => void refreshAgyModels(true, antigravityActiveAccountId)}
                          className="inline-flex items-center gap-1.5 rounded-md border border-edge bg-surface-muted/60 px-2.5 py-1 text-xs font-medium text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
                        >
                          <IconRefresh size={12} />
                          <span>{t("chat.agyAccount.retryModels")}</span>
                        </button>
                      </div>
                    ) : (
                      <div className="shrink-0 px-3 py-2 text-[13px] text-content-subtle">
                        {t("chat.model.noneAvailable")}
                      </div>
                    )
                  )}
                </>
              )}

              {/* ── configs view: the group list (drill-down target) ── */}
              {view === "configs" && (
                <>
                  <div className="shrink-0">
                    <div className="px-1 pt-0.5">
                      {listGroup ? (
                        <Menu.Item
                          closeOnClick={false}
                          onClick={() => setView("models")}
                          className="flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-[12.5px] font-semibold text-content outline-none select-none transition-colors duration-100 data-[highlighted]:bg-surface-muted"
                        >
                          <IconChevronLeft size={14} className="shrink-0 opacity-70" />
                          {t("chat.model.configsTitle")}
                        </Menu.Item>
                      ) : (
                        <div className="px-2 py-1.5 text-[12.5px] font-semibold text-content select-none">
                          {t("chat.model.configsTitle")}
                        </div>
                      )}
                    </div>
                    <div className="my-1 border-t border-edge/60" />
                  </div>
                  <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
                    {groups.map((g) => {
                      const isActive = isClaude
                        ? activeGroup?.key === g.key ||
                          (!activeGroup &&
                            (g.key === activeClaudeProviderId ||
                              (customModels.length === 0 && g.key === CLAUDE_CLI_CONFIG_ID)))
                        : activeGroup?.key === g.key;
                      const pickable = g.models.length > 0;
                      const rowContent = (
                        <>
                          <span className="flex min-w-0 items-center gap-2">
                            <span
                              className="model-group-avatar"
                              style={{ background: avatarColor(g.key) }}
                              aria-hidden
                            >
                              {initialOf(g.name)}
                            </span>
                            <span className="truncate font-medium">{g.name}</span>
                          </span>
                          <span className="ml-2 flex shrink-0 items-center gap-1.5">
                            {g.host && (
                              <span className="min-w-0 truncate text-[11px] text-content-subtle">
                                {g.host}
                              </span>
                            )}
                            <span className="shrink-0 text-xs text-content-subtle">{g.models.length}</span>
                            {isActive && <IconCheck size={14} className="shrink-0" />}
                          </span>
                        </>
                      );
                      return pickable ? (
                        <Menu.Item
                          key={g.key}
                          closeOnClick={false}
                          onClick={() => pickGroup(g)}
                          title={g.rowTitle}
                          className={rowCls(false)}
                        >
                          {rowContent}
                        </Menu.Item>
                      ) : (
                        <div key={g.key} className={rowCls(false)} title={g.rowTitle}>
                          {rowContent}
                        </div>
                      );
                    })}
                  </div>
                </>
              )}

              {/* ── accounts view (Antigravity multi-account switcher) ── */}
              {view === "accounts" && isAntigravity && (
                <>
                  <div className="shrink-0">
                    <div className="px-1 pt-0.5">
                      <button
                        type="button"
                        onClick={() => setView("models")}
                        className="flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-xs font-medium text-content-muted transition-colors hover:bg-surface-muted hover:text-content"
                      >
                        <IconChevronLeft size={13} className="shrink-0" />
                        <span>{t("chat.agyAccount.backToModels")}</span>
                      </button>
                    </div>
                    <div className="my-1 border-t border-edge/60" />
                    <div className="px-3 py-1 text-xs uppercase tracking-wide text-content-subtle">
                      {t("chat.agyAccount.section")}
                    </div>
                    {accountError && (
                      <div className="mx-2 mb-1 rounded-md border border-danger/40 bg-danger/10 px-2.5 py-1.5 text-[11px] text-danger">
                        {accountError}
                      </div>
                    )}
                  </div>
                  <div className="min-h-0 max-h-60 flex-1 overflow-y-auto overscroll-contain">
                    {antigravityAccounts.map((acc) => {
                      const isActive = acc.id === antigravityActiveAccountId;
                      const isSwitching = switchingAccountId === acc.id;
                      const displayName =
                        acc.method === "default" ? t("chat.agyAccount.defaultName") : acc.name;
                      return (
                        <div
                          key={acc.id}
                          onClick={() => void handleSelectAgyAccount(acc.id)}
                          className={cn(
                            rowCls(isActive),
                            "group cursor-pointer hover:bg-surface-muted",
                            switchingAccountId != null && !isSwitching && "pointer-events-none opacity-60",
                            isSwitching && "pointer-events-none bg-surface-muted/80",
                          )}
                        >
                          <span className="flex min-w-0 flex-1 items-center gap-2">
                            <span
                              className="model-group-avatar shrink-0"
                              style={{ background: avatarColor(acc.id) }}
                              aria-hidden
                            >
                              {acc.method === "default" ? (
                                <IconUser size={12} />
                              ) : (
                                initialOf(displayName)
                              )}
                            </span>
                            <span className="min-w-0 flex-1">
                              <span className="flex items-center gap-1.5">
                                <span className="truncate font-medium">{displayName}</span>
                                <span className="shrink-0 rounded bg-surface-muted px-1 py-0.5 text-[10px] text-content-subtle">
                                  {agyMethodBadge(acc.method)}
                                </span>
                              </span>
                              {acc.hint && (
                                <span className="block truncate text-[11px] text-content-subtle">
                                  {acc.hint}
                                </span>
                              )}
                            </span>
                          </span>
                          <span className="flex shrink-0 items-center gap-1">
                            {acc.method !== "default" && !isSwitching && (
                              <button
                                type="button"
                                onClick={(e) => void handleDeleteAgyAccount(e, acc.id)}
                                title={t("chat.agyAccount.deleteTitle")}
                                className="inline-flex h-5 w-5 items-center justify-center rounded text-content-subtle opacity-0 transition-opacity hover:bg-danger/15 hover:text-danger group-hover:opacity-100"
                              >
                                <IconTrash size={12} />
                              </button>
                            )}
                            {isSwitching ? (
                              <IconLoader2 size={14} className="shrink-0 animate-spin text-accent" />
                            ) : (
                              isActive && <IconCheck size={14} className="shrink-0 text-accent" />
                            )}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                  <div className="shrink-0">
                    <div className="my-1 border-t border-edge/60" />
                    <button
                      type="button"
                      onClick={() => {
                        setOpen(false);
                        setAccountDialogOpen(true);
                      }}
                      className="flex w-full items-center gap-2 px-3 py-2 text-left text-[13px] text-content-muted transition-colors hover:bg-surface-muted hover:text-content"
                    >
                      <IconPlus size={14} />
                      <span>{t("chat.agyAccount.add")}</span>
                    </button>
                    {isElectron && (!controller || controller.allowManage) && (
                      <button
                        type="button"
                        onClick={() => {
                          setOpen(false);
                          setSettingsOpen(true, "custom-models:gemini");
                        }}
                        className="flex w-full items-center gap-2 px-3 py-2 text-left text-[13px] text-content-muted transition-colors hover:bg-surface-muted hover:text-content"
                      >
                        <IconUser size={14} />
                        <span>{t("chat.agyAccount.manageInSettings")}</span>
                      </button>
                    )}
                  </div>
                </>
              )}

              {/* Manage-models entry — shown for providers that own a model
                  configuration surface (claude + pi + codex + opencode). All
                  live on the unified "custom-models" settings page,
                  distinguished by a type badge in its left list. */}
              {manageTarget && (!controller || controller.allowManage) && (
                <div className="shrink-0">
                  <div className="my-1 border-t border-edge" />
                  {isElectron ? (
                    <Menu.Item
                      onClick={() => setSettingsOpen(true, manageTarget)}
                      className={cn(
                        "flex w-full items-center gap-2 px-3 py-2 text-left text-[13px] outline-none select-none",
                        "text-content-muted data-[highlighted]:bg-surface-muted data-[highlighted]:text-content",
                      )}
                    >
                      <IconPlus size={14} />
                      <span>{t("chat.model.manage")}</span>
                    </Menu.Item>
                  ) : (
                    <div className="px-3 py-2 text-[11px] text-content-subtle">
                      {t("layout.mobile.desktopOnlyManage")}
                    </div>
                  )}
                </div>
              )}
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>
      {hint &&
        createPortal(
          <div
            ref={hintRef}
            className="model-pick-hint flex items-center gap-1.5 rounded-lg border border-warning/40 bg-surface px-2.5 py-1.5 text-xs font-medium text-warning shadow-lg"
            style={{ left: hint.x, top: hint.y }}
          >
            <IconAlertTriangle size={13} className="shrink-0" />
            <span>{t("chat.model.pickHint")}</span>
          </div>,
          document.body,
        )}
      {isAntigravity && (
        <AntigravityAccountDialog
          open={accountDialogOpen}
          sessionId={sessionId}
          onAccountSelected={
            controller?.onAccountChange
              ? (id) => {
                  controller.onAccountChange?.(id);
                  void refreshAgyModels(false, id);
                }
              : undefined
          }
          onClose={() => setAccountDialogOpen(false)}
        />
      )}
    </>
  );
}
