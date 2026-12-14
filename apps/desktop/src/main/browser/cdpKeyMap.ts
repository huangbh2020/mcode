/**
 * Key-combo parser shared by the embedded browser (`BrowserManager.sendKeys`)
 * and the real-Chrome CDP relay (`agentBrowserTools`).
 *
 * Pure module (zero Electron imports) so both Electron and Node smoke tests
 * share identical key/modifier semantics. Produces both:
 *  - Electron `webContents.sendInputEvent` accelerator fields (`electronKey`,
 *    `modifiers`) for fallback delivery when the CDP debugger slot is held by
 *    DevTools;
 *  - Chrome DevTools Protocol `Input.dispatchKeyEvent` parameters
 *    (`cdpKeyDown` / `cdpKeyUp`) for background-safe, focus-preserving input.
 */

export type KeyModifier = "control" | "shift" | "alt" | "meta";

export interface CdpKeyEventParams {
  type: "keyDown" | "rawKeyDown" | "keyUp";
  modifiers: number;
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  nativeVirtualKeyCode: number;
  text?: string;
  unmodifiedText?: string;
}

export interface ParsedKeyCombo {
  /** Normalized modifiers for Electron `sendInputEvent`. */
  modifiers: KeyModifier[];
  /** Electron accelerator keyCode (e.g. "Enter", "Esc", "Up", "a"). */
  electronKey: string;
  /** CDP modifier bitmask: Alt=1, Ctrl=2, Meta=4, Shift=8. */
  cdpModifiers: number;
  /** CDP `Input.dispatchKeyEvent` payload for press. */
  cdpKeyDown: CdpKeyEventParams;
  /** CDP `Input.dispatchKeyEvent` payload for release. */
  cdpKeyUp: CdpKeyEventParams;
}

interface NamedKeySpec {
  electronKey: string;
  key: string;
  code: string;
  vk: number;
  text?: string;
}

const NAMED_KEYS: Record<string, NamedKeySpec> = {
  enter: { electronKey: "Enter", key: "Enter", code: "Enter", vk: 13, text: "\r" },
  return: { electronKey: "Enter", key: "Enter", code: "Enter", vk: 13, text: "\r" },
  tab: { electronKey: "Tab", key: "Tab", code: "Tab", vk: 9 },
  esc: { electronKey: "Esc", key: "Escape", code: "Escape", vk: 27 },
  escape: { electronKey: "Esc", key: "Escape", code: "Escape", vk: 27 },
  space: { electronKey: "Space", key: " ", code: "Space", vk: 32, text: " " },
  spacebar: { electronKey: "Space", key: " ", code: "Space", vk: 32, text: " " },
  backspace: { electronKey: "Backspace", key: "Backspace", code: "Backspace", vk: 8 },
  delete: { electronKey: "Del", key: "Delete", code: "Delete", vk: 46 },
  del: { electronKey: "Del", key: "Delete", code: "Delete", vk: 46 },
  up: { electronKey: "Up", key: "ArrowUp", code: "ArrowUp", vk: 38 },
  arrowup: { electronKey: "Up", key: "ArrowUp", code: "ArrowUp", vk: 38 },
  down: { electronKey: "Down", key: "ArrowDown", code: "ArrowDown", vk: 40 },
  arrowdown: { electronKey: "Down", key: "ArrowDown", code: "ArrowDown", vk: 40 },
  left: { electronKey: "Left", key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
  arrowleft: { electronKey: "Left", key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
  right: { electronKey: "Right", key: "ArrowRight", code: "ArrowRight", vk: 39 },
  arrowright: { electronKey: "Right", key: "ArrowRight", code: "ArrowRight", vk: 39 },
  pageup: { electronKey: "PageUp", key: "PageUp", code: "PageUp", vk: 33 },
  pagedown: { electronKey: "PageDown", key: "PageDown", code: "PageDown", vk: 34 },
  home: { electronKey: "Home", key: "Home", code: "Home", vk: 36 },
  end: { electronKey: "End", key: "End", code: "End", vk: 35 },
  insert: { electronKey: "Ins", key: "Insert", code: "Insert", vk: 45 },
  ins: { electronKey: "Ins", key: "Insert", code: "Insert", vk: 45 },
};

function computeCdpModifierMask(modifiers: KeyModifier[]): number {
  let mask = 0;
  for (const m of modifiers) {
    if (m === "alt") mask |= 1;
    else if (m === "control") mask |= 2;
    else if (m === "meta") mask |= 4;
    else if (m === "shift") mask |= 8;
  }
  return mask;
}

function resolveSingleCharSpec(ch: string, hasShift: boolean): NamedKeySpec {
  const lower = ch.toLowerCase();
  const upper = ch.toUpperCase();
  if (/^[a-z]$/.test(lower)) {
    const vk = upper.charCodeAt(0);
    const key = hasShift ? upper : lower;
    return {
      electronKey: lower,
      key,
      code: `Key${upper}`,
      vk,
      text: key,
    };
  }
  if (/^[0-9]$/.test(ch)) {
    return {
      electronKey: ch,
      key: ch,
      code: `Digit${ch}`,
      vk: ch.charCodeAt(0),
      text: ch,
    };
  }
  return {
    electronKey: lower,
    key: ch,
    code: "",
    vk: ch.charCodeAt(0),
    text: ch,
  };
}

function resolveKeySpec(raw: string, hasShift: boolean): NamedKeySpec | null {
  const key = raw.trim();
  if (!key) return null;
  const lower = key.toLowerCase();
  if (NAMED_KEYS[lower]) return NAMED_KEYS[lower];
  const fnMatch = lower.match(/^f([1-9]|1\d|2[0-4])$/);
  if (fnMatch) {
    const n = Number(fnMatch[1]);
    const label = `F${n}`;
    return {
      electronKey: label,
      key: label,
      code: label,
      vk: 111 + n, // F1 = 112 ... F24 = 135
    };
  }
  if (key.length === 1) {
    return resolveSingleCharSpec(key, hasShift);
  }
  return null;
}

/**
 * Parse a key combo like `"Control+Shift+Enter"` or `"ArrowDown"` into both
 * Electron accelerator fields and CDP `Input.dispatchKeyEvent` payloads.
 */
export function parseKeyCombo(
  combo: string,
  platform: NodeJS.Platform = process.platform,
): ParsedKeyCombo | { error: string } {
  const parts = combo
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return { error: "按键为空" };

  const modifiers: KeyModifier[] = [];
  let rawKey: string | null = null;
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === "control" || lower === "ctrl") {
      if (!modifiers.includes("control")) modifiers.push("control");
    } else if (lower === "cmdorctrl") {
      const m: KeyModifier = platform === "darwin" ? "meta" : "control";
      if (!modifiers.includes(m)) modifiers.push(m);
    } else if (lower === "meta" || lower === "cmd" || lower === "command" || lower === "super" || lower === "win") {
      if (!modifiers.includes("meta")) modifiers.push("meta");
    } else if (lower === "alt" || lower === "option") {
      if (!modifiers.includes("alt")) modifiers.push("alt");
    } else if (lower === "shift") {
      if (!modifiers.includes("shift")) modifiers.push("shift");
    } else if (rawKey === null) {
      rawKey = part;
    } else {
      return { error: `一次只能按一个主键:"${combo}"` };
    }
  }
  if (rawKey === null) return { error: `组合键缺少主键:"${combo}"` };

  const hasShift = modifiers.includes("shift");
  const spec = resolveKeySpec(rawKey, hasShift);
  if (!spec) {
    return {
      error: `无法识别的按键 "${rawKey}"(支持 Enter/Escape/Tab/Arrow*/PageUp/F1-F12/单字符等)`,
    };
  }

  const cdpModifiers = computeCdpModifierMask(modifiers);
  const hasCommandMod = modifiers.includes("control") || modifiers.includes("alt") || modifiers.includes("meta");
  const emitText = !hasCommandMod && typeof spec.text === "string" && spec.text.length > 0;

  const cdpKeyDown: CdpKeyEventParams = {
    type: emitText ? "keyDown" : "rawKeyDown",
    modifiers: cdpModifiers,
    key: spec.key,
    code: spec.code,
    windowsVirtualKeyCode: spec.vk,
    nativeVirtualKeyCode: spec.vk,
    ...(emitText ? { text: spec.text, unmodifiedText: spec.text } : {}),
  };
  const cdpKeyUp: CdpKeyEventParams = {
    type: "keyUp",
    modifiers: cdpModifiers,
    key: spec.key,
    code: spec.code,
    windowsVirtualKeyCode: spec.vk,
    nativeVirtualKeyCode: spec.vk,
  };

  return {
    modifiers,
    electronKey: spec.electronKey,
    cdpModifiers,
    cdpKeyDown,
    cdpKeyUp,
  };
}
