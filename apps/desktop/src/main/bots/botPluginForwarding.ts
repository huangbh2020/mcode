/**
 * Pure helpers for forwarding `@`-mentioned plugins from a Bot coordinator
 * session to its isolated Worker sessions.
 *
 * Security & scoping rules:
 *  - Omitting `requestedPluginKeys` defaults to forwarding only the plugins
 *    `@-mentioned` in the owner's latest non-wakeup turn
 *    (`parentLastTurnPluginMentions`).
 *  - Explicitly passing `requestedPluginKeys` intersects against
 *    `parentMentionedPluginKeys ∩ enabledPluginKeys` so a Bot can never
 *    activate an `on-mention` plugin the owner did not authorize via `@`.
 *  - Passing `[]` means "forward no new plugins for this call" while still
 *    preserving any plugins previously activated on an existing Worker.
 *  - Follow-ups (`bot_worker_send`) take the set union with
 *    `existingWorkerPluginKeys` so previously activated plugins survive idle
 *    `runtimeManager.dispose()` and only expand when new keys are added.
 */
import type { PluginMentionRef } from "@contracts/pluginApp";

export interface ForwardedWorkerPlugins {
  /** Union of existing worker plugin keys + newly forwarded keys for this call. */
  pluginKeys: string[];
  /** Newly forwarded plugin keys added on this call (subset of `pluginKeys`). */
  addedPluginKeys: string[];
  /** Plugin mention refs whose `<plugin_context>` should be injected on this turn. */
  pluginMentions: PluginMentionRef[];
}

export interface ResolveWorkerForwardedPluginsInput {
  requestedPluginKeys?: readonly string[];
  parentMentionedPluginKeys: readonly string[];
  parentLastTurnPluginMentions: readonly PluginMentionRef[];
  parentLastMentionsByPluginKey?: ReadonlyMap<string, readonly PluginMentionRef[]>;
  existingWorkerPluginKeys?: readonly string[];
  enabledPluginKeys: ReadonlySet<string>;
}

function uniqueNonEmpty(keys: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of keys) {
    const key = raw.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

export function resolveWorkerForwardedPlugins(
  input: ResolveWorkerForwardedPluginsInput,
): ForwardedWorkerPlugins {
  const existingKeys = uniqueNonEmpty(input.existingWorkerPluginKeys ?? []);
  const existingSet = new Set(existingKeys);
  const authorizedSet = new Set(uniqueNonEmpty(input.parentMentionedPluginKeys));

  let candidateKeys: string[];
  let candidateMentions: PluginMentionRef[];

  if (input.requestedPluginKeys === undefined) {
    // Default implicit forwarding: only plugins @-mentioned in the owner's current turn.
    candidateMentions = input.parentLastTurnPluginMentions.filter((m) =>
      input.enabledPluginKeys.has(m.pluginKey),
    );
    candidateKeys = uniqueNonEmpty(candidateMentions.map((m) => m.pluginKey));
  } else {
    const requested = uniqueNonEmpty(input.requestedPluginKeys);
    if (requested.length === 0) {
      // Explicit `[]`: do not forward any new plugin from this call.
      candidateKeys = [];
      candidateMentions = [];
    } else {
      candidateKeys = requested.filter(
        (key) => authorizedSet.has(key) && input.enabledPluginKeys.has(key),
      );
      const allowedSet = new Set(candidateKeys);
      const fromLastTurn = input.parentLastTurnPluginMentions.filter((m) =>
        allowedSet.has(m.pluginKey),
      );
      const keysCoveredByLastTurn = new Set(fromLastTurn.map((m) => m.pluginKey));
      candidateMentions = [...fromLastTurn];
      if (input.parentLastMentionsByPluginKey) {
        for (const key of candidateKeys) {
          if (keysCoveredByLastTurn.has(key)) continue;
          const cached = input.parentLastMentionsByPluginKey.get(key);
          if (cached && cached.length > 0) {
            candidateMentions.push(...cached);
          }
        }
      }
    }
  }

  const pluginKeys = [...existingKeys];
  const addedPluginKeys: string[] = [];
  for (const key of candidateKeys) {
    if (!existingSet.has(key)) {
      existingSet.add(key);
      pluginKeys.push(key);
      addedPluginKeys.push(key);
    }
  }

  return {
    pluginKeys,
    addedPluginKeys,
    pluginMentions: candidateMentions,
  };
}

export interface SessionPluginMentionTracker {
  mentionedPluginKeys: Set<string>;
  lastTurnPluginMentions: PluginMentionRef[];
  lastMentionsByPluginKey: Map<string, PluginMentionRef[]>;
}

/** Update a session's plugin mention state at turn start.
 *  - Normal turns with `pluginMentions` replace `lastTurnPluginMentions`, add
 *    each key to `mentionedPluginKeys`, and refresh `lastMentionsByPluginKey`
 *    for those keys.
 *  - Normal turns without `pluginMentions` clear `lastTurnPluginMentions`
 *    (while keeping `mentionedPluginKeys` as the session-level grant set).
 *  - Auto-wakeup turns (`preserveLastTurnPluginMentions: true`) leave
 *    `lastTurnPluginMentions` untouched when no new mentions are attached. */
export function applyTurnPluginMentions(
  state: SessionPluginMentionTracker,
  input: {
    pluginMentions?: readonly PluginMentionRef[];
    activePluginToolKeys?: readonly string[];
    preserveLastTurnPluginMentions?: boolean;
  },
): void {
  if (input.activePluginToolKeys && input.activePluginToolKeys.length > 0) {
    for (const pk of input.activePluginToolKeys) {
      if (pk) state.mentionedPluginKeys.add(pk);
    }
  }
  if (input.pluginMentions && input.pluginMentions.length > 0) {
    state.lastTurnPluginMentions = [...input.pluginMentions];
    const grouped = new Map<string, PluginMentionRef[]>();
    for (const pm of input.pluginMentions) {
      state.mentionedPluginKeys.add(pm.pluginKey);
      const bucket = grouped.get(pm.pluginKey);
      if (bucket) bucket.push(pm);
      else grouped.set(pm.pluginKey, [pm]);
    }
    for (const [pk, list] of grouped.entries()) {
      state.lastMentionsByPluginKey.set(pk, list);
    }
  } else if (!input.preserveLastTurnPluginMentions) {
    state.lastTurnPluginMentions = [];
  }
}
