/**
 * Security classification and target-app resolution for `mcode-desktop`.
 *
 * Pure module (no Electron imports) — directly unit/smoke-tested.
 *
 * Security posture:
 * - **Fail-Closed**: Only explicitly listed read-only perception tools are
 *   classified as `"read"`. Any unknown future tool added by upstream
 *   `cua-driver` defaults to `"write"` (requires approval / App gate).
 * - **High-risk actions**: Destructive lifecycle tools (`kill_app` etc.) and
 *   destructive hotkeys (`Alt+F4`, `Cmd+Q`, `Ctrl+W`, `Cmd+W`, `Win+L`,
 *   `Ctrl+Alt+Delete`) are classified as `"high_risk"`, which never auto-pass
 *   via the App allowlist (always prompt once unless in bypassPermissions).
 * - **Self-approval prevention**: Actions targeting Mcode's own process PID or
 *   window are unconditionally blocked so an agent cannot click its own
 *   approval dialog.
 */

export type DesktopToolRisk = "read" | "write" | "high_risk";

/** Explicitly verified read-only perception/diagnostic tools. */
const READ_ONLY_TOOLS = new Set<string>([
  "list_apps",
  "list_windows",
  "get_window_state",
  "get_browser_state",
  "get_desktop_state",
  "get_accessibility_tree",
  "get_screen_size",
  "get_cursor_position",
  "get_agent_cursor_state",
  "get_config",
  "get_guide",
  "get_recording_state",
  "get_session",
  "list_sessions",
  "check_permissions",
  "check_for_update",
  "debug_window_info",
  "parse_visual_regions",
  "page",
  "zoom",
  "verify_state",
  "screenshot",
  "capture_screenshot",
  "take_screenshot",
  "get_active_window",
  "get_focused_window",
  "find_elements",
  "get_element",
  "get_element_info",
  "list_displays",
  "list_monitors",
  "get_displays",
  "get_clipboard",
  "read_screen",
  "status",
  "health",
  "doctor",
]);

/** Explicitly destructive tools that never bypass approval via the App allowlist. */
const HIGH_RISK_TOOLS = new Set<string>([
  "kill_app",
  "quit_app",
  "close_app",
  "terminate_app",
  "force_quit",
  "close_window",
]);

/** Destructive hotkey combos normalized to sorted lowercase tokens. */
const HIGH_RISK_HOTKEY_SIGNATURES = new Set<string>([
  "alt+f4",
  "cmd+q",
  "command+q",
  "meta+q",
  "super+q",
  "ctrl+w",
  "control+w",
  "cmd+w",
  "command+w",
  "meta+w",
  "alt+ctrl+delete",
  "alt+control+delete",
  "alt+ctrl+del",
  "l+win",
  "l+meta",
  "l+super",
  "ctrl+q+shift",
  "cmd+q+shift",
]);

function normalizeKeyToken(k: string): string {
  const s = k.trim().toLowerCase();
  if (s === "control") return "ctrl";
  if (s === "command" || s === "cmd") return "cmd";
  if (s === "option") return "alt";
  if (s === "del") return "delete";
  if (s === "windows" || s === "win") return "win";
  return s;
}

function extractHotkeyTokens(args: Record<string, unknown>): string[] {
  const tokens: string[] = [];
  for (const field of ["keys", "hotkey", "combo", "shortcut", "key", "modifiers"]) {
    const val = args[field];
    if (typeof val === "string" && val.trim()) {
      for (const part of val.split(/[+\s,]+/)) {
        if (part.trim()) tokens.push(normalizeKeyToken(part));
      }
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === "string" && item.trim()) {
          tokens.push(normalizeKeyToken(item));
        }
      }
    }
  }
  return tokens;
}

export function isHighRiskHotkey(args: Record<string, unknown>): boolean {
  const tokens = extractHotkeyTokens(args);
  if (tokens.length < 2) return false;
  const sig = [...new Set(tokens)].sort().join("+");
  return HIGH_RISK_HOTKEY_SIGNATURES.has(sig);
}

/**
 * True when a mutating desktop tool call will take over the user's physical
 * mouse pointer or forcibly raise/activate a window to the OS foreground:
 *  - `bring_to_front`
 *  - explicit `delivery_mode: "foreground"` (triggers SetForegroundWindow + SendInput)
 *  - `scope: "desktop"` or `target: { kind: "desktop" }` (moves the real OS cursor)
 *
 * Elevated to `"high_risk"` so an app-level allowlist (e.g. trusted Chrome)
 * permits silent background CDP / UIA actions while still requiring explicit
 * user confirmation before hijacking the user's mouse or foreground focus.
 */
export function isForegroundTakeoverAction(
  toolName: string,
  args: Record<string, unknown>,
): boolean {
  const name = toolName.trim().toLowerCase();
  if (READ_ONLY_TOOLS.has(name)) return false;
  if (name === "bring_to_front") return true;

  const delivery = typeof args.delivery_mode === "string" ? args.delivery_mode.trim().toLowerCase() : "";
  if (delivery === "foreground") return true;

  const scope = typeof args.scope === "string" ? args.scope.trim().toLowerCase() : "";
  if (scope === "desktop") return true;

  const target = args.target;
  if (target && typeof target === "object" && !Array.isArray(target)) {
    const kind = typeof (target as Record<string, unknown>).kind === "string"
      ? String((target as Record<string, unknown>).kind).trim().toLowerCase()
      : "";
    if (kind === "desktop") return true;
  }

  if (name === "run_steps" || name === "run_script") {
    const steps = Array.isArray(args.steps) ? args.steps : [];
    for (const step of steps) {
      if (step && typeof step === "object") {
        const s = step as Record<string, unknown>;
        const stepTool =
          typeof s.tool === "string"
            ? s.tool
            : typeof s.action === "string"
              ? s.action
              : typeof s.name === "string"
                ? s.name
                : "";
        const stepArgs =
          s.args && typeof s.args === "object"
            ? (s.args as Record<string, unknown>)
            : s.arguments && typeof s.arguments === "object"
              ? (s.arguments as Record<string, unknown>)
              : s;
        if (stepTool && isForegroundTakeoverAction(stepTool, stepArgs)) {
          return true;
        }
      }
    }
  }

  return false;
}

/** Classify a `cua-driver` tool call (bare tool name without `mcp__mcode-desktop__`). */
export function classifyDesktopTool(
  toolName: string,
  args: Record<string, unknown>,
): DesktopToolRisk {
  const name = toolName.trim().toLowerCase();
  if (READ_ONLY_TOOLS.has(name)) return "read";
  if (HIGH_RISK_TOOLS.has(name)) return "high_risk";
  if (isForegroundTakeoverAction(name, args)) return "high_risk";

  if (name === "hotkey" || name === "press_key" || name === "key_combo" || name === "shortcut") {
    if (isHighRiskHotkey(args)) return "high_risk";
  }

  // Batch scripts (`run_steps` / `run_script`) may embed high-risk actions.
  if (name === "run_steps" || name === "run_script") {
    const steps = Array.isArray(args.steps) ? args.steps : [];
    for (const step of steps) {
      if (step && typeof step === "object") {
        const s = step as Record<string, unknown>;
        const stepTool =
          typeof s.tool === "string"
            ? s.tool
            : typeof s.action === "string"
              ? s.action
              : typeof s.name === "string"
                ? s.name
                : "";
        const stepArgs =
          s.args && typeof s.args === "object"
            ? (s.args as Record<string, unknown>)
            : s.arguments && typeof s.arguments === "object"
              ? (s.arguments as Record<string, unknown>)
              : s;
        if (stepTool && classifyDesktopTool(stepTool, stepArgs) === "high_risk") {
          return "high_risk";
        }
      }
    }
  }

  // Fail-closed: everything not in READ_ONLY_TOOLS is treated as mutating.
  return "write";
}

export interface ResolvedDesktopTarget {
  appName?: string;
  windowId?: string;
  windowTitle?: string;
  pid?: number;
}

interface CachedWindowEntry {
  windowId: string;
  appName?: string;
  title?: string;
  pid?: number;
}

/**
 * Per-host cache mapping `window_id` and `element_token` values observed in
 * read responses (`list_windows`, `get_window_state`, `get_accessibility_tree`)
 * back to their owning app name and PID.
 */
export class WindowTargetIndex {
  private windows = new Map<string, CachedWindowEntry>();
  private tokens = new Map<string, ResolvedDesktopTarget>();

  private putWindow(entry: CachedWindowEntry): void {
    if (!entry.windowId) return;
    const prev = this.windows.get(entry.windowId);
    this.windows.set(entry.windowId, {
      windowId: entry.windowId,
      appName: entry.appName || prev?.appName,
      title: entry.title || prev?.title,
      pid: entry.pid ?? prev?.pid,
    });
    if (this.windows.size > 500) {
      const oldest = this.windows.keys().next().value;
      if (oldest !== undefined) this.windows.delete(oldest);
    }
  }

  private putToken(token: string, target: ResolvedDesktopTarget): void {
    if (!token || (!target.appName && !target.pid && !target.windowId)) return;
    this.tokens.set(token, target);
    if (this.tokens.size > 4000) {
      const oldest = this.tokens.keys().next().value;
      if (oldest !== undefined) this.tokens.delete(oldest);
    }
  }

  /** Best-effort ingestion of read tool results to keep window/token mappings fresh. */
  ingestToolResult(
    _toolName: string,
    callArgs: Record<string, unknown>,
    content: Array<Record<string, unknown>>,
  ): void {
    const callTarget = this.resolveFromArgs(callArgs);
    for (const block of content) {
      if (block.type !== "text" || typeof block.text !== "string") continue;
      const text = block.text.trim();
      if (!text) continue;
      if (text.startsWith("{") || text.startsWith("[")) {
        try {
          const parsed: unknown = JSON.parse(text);
          this.walkObject(parsed, callTarget);
        } catch {
          /* non-JSON text */
        }
      }
    }
  }

  private walkObject(node: unknown, inherited: ResolvedDesktopTarget, depth = 0): void {
    if (depth > 8 || !node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) this.walkObject(item, inherited, depth + 1);
      return;
    }
    const obj = node as Record<string, unknown>;
    const windowId = readString(obj, ["window_id", "windowId", "hwnd"]);
    const appName = readString(obj, ["app_name", "appName", "app", "application", "process_name", "processName", "bundle_id"]);
    const title = readString(obj, ["window_title", "windowTitle", "title"]);
    const pid = readNumber(obj, ["pid", "process_id", "processId"]);

    const merged: ResolvedDesktopTarget = {
      appName: appName ?? inherited.appName,
      windowId: windowId ?? inherited.windowId,
      windowTitle: title ?? inherited.windowTitle,
      pid: pid ?? inherited.pid,
    };

    if (windowId && (merged.appName || merged.windowTitle || merged.pid !== undefined)) {
      this.putWindow({
        windowId,
        appName: merged.appName,
        title: merged.windowTitle,
        pid: merged.pid,
      });
    }

    const token = readString(obj, ["element_token", "elementToken", "token", "ref"]);
    if (token && (merged.appName || merged.pid !== undefined || merged.windowId)) {
      this.putToken(token, merged);
    }
    // Index opaque browser target/tab capabilities from `get_browser_state` so
    // follow-up `browser_click` / `browser_type` / `browser_navigate` calls
    // resolve back to their owning Chrome/Edge app for allowlist + self-guard.
    const browserTargetId = readString(obj, ["target_id", "targetId"]);
    if (browserTargetId && (merged.appName || merged.pid !== undefined || merged.windowId)) {
      this.putToken(`bt:${browserTargetId}`, merged);
    }
    const browserTabId = readString(obj, ["tab_id", "tabId"]);
    if (browserTabId && (merged.appName || merged.pid !== undefined || merged.windowId)) {
      this.putToken(`tab:${browserTabId}`, merged);
    }

    for (const val of Object.values(obj)) {
      if (val && typeof val === "object") {
        this.walkObject(val, merged, depth + 1);
      }
    }
  }

  /** Resolve target app/window/pid from tool arguments + cached index. */
  resolveFromArgs(args: Record<string, unknown>): ResolvedDesktopTarget {
    const directApp = readString(args, [
      "app",
      "app_name",
      "appName",
      "application",
      "target_app",
      "process_name",
      "processName",
      "bundle_id",
    ]);
    const windowId = readString(args, ["window_id", "windowId", "hwnd", "window"]);
    const windowTitle = readString(args, ["window_title", "windowTitle", "title"]);
    const directPid = readNumber(args, ["pid", "process_id", "processId"]);
    const token = readString(args, ["element_token", "elementToken", "token", "element", "ref"]);
    const browserTargetId = readString(args, ["target_id", "targetId"]);
    const browserTabId = readString(args, ["tab_id", "tabId"]);

    const fromWindow = windowId ? this.windows.get(windowId) : undefined;
    const fromToken =
      (token ? this.tokens.get(token) : undefined) ??
      (browserTabId ? this.tokens.get(`tab:${browserTabId}`) : undefined) ??
      (browserTargetId ? this.tokens.get(`bt:${browserTargetId}`) : undefined);

    return {
      appName: directApp ?? fromWindow?.appName ?? fromToken?.appName,
      windowId: windowId ?? fromToken?.windowId,
      windowTitle: windowTitle ?? fromWindow?.title ?? fromToken?.windowTitle,
      pid: directPid ?? fromWindow?.pid ?? fromToken?.pid,
    };
  }
}

function readString(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.trim()) return v.trim();
    if (typeof v === "number" && Number.isFinite(v) && (k.includes("id") || k === "hwnd")) {
      return String(v);
    }
  }
  return undefined;
}

function readNumber(obj: Record<string, unknown>, keys: string[]): number | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "number" && Number.isInteger(v) && v > 0) return v;
  }
  return undefined;
}

/** Normalize an app identifier for allowlist matching (case-insensitive, strip `.exe`/`.app`). */
export function normalizeDesktopAppName(raw: string): string {
  let s = raw.trim().toLowerCase();
  if (s.endsWith(".exe")) s = s.slice(0, -4);
  else if (s.endsWith(".app")) s = s.slice(0, -4);
  return s.trim();
}

/**
 * Self-approval prevention hard guard: returns true when a mutating target
 * points at Mcode's own process or window.
 */
export function isSelfMcodeTarget(
  target: ResolvedDesktopTarget,
  selfPid: number = process.pid,
): boolean {
  if (target.pid !== undefined && target.pid === selfPid) return true;
  if (target.appName) {
    const norm = normalizeDesktopAppName(target.appName);
    if (norm === "mcode" || norm === "my-claude-gui") return true;
  }
  if (target.windowTitle) {
    const t = target.windowTitle.trim().toLowerCase();
    if (t === "mcode" || t.startsWith("mcode —") || t.startsWith("mcode -")) {
      return true;
    }
  }
  return false;
}
