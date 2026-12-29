/**
 * Pure scoping helpers for filtering `Automation` records (regular project
 * scheduled tasks and Bot routines) to the currently viewed chat context.
 *
 * Rules:
 *  - Soft-deleted rows (`deletedAt != null`) are always excluded.
 *  - Inside a Bot session (`home` / `chat` / `bot-worker` / `delegated` /
 *    `init` / `channel` / `look-around` / `tidy` / `routine`), only automations owned by
 *    that exact Bot (`task.botId === scope.botId`) match.
 *  - Inside a regular project session (no `botId`, valid non-placeholder
 *    `projectId`), only non-Bot automations belonging to that project
 *    (`!task.botId && task.projectId === scope.projectId`) match.
 *  - Missing context or the hidden `__mcode_bots_home__` placeholder project
 *    without a `botId` never falls back to the global list — returns `[]`.
 */
import type { Automation } from "@contracts/automation";
import { BOT_HOME_PROJECT_ID } from "@contracts/bot";

/** Stable empty array for React/Zustand callers. */
export const EMPTY_AUTOMATIONS: Automation[] = [];

export interface AutomationScope {
  botId?: string | null;
  projectId?: string | null;
}

export function isAutomationInScope(task: Automation, scope: AutomationScope): boolean {
  if (task.deletedAt != null) return false;
  const botId = scope.botId || null;
  if (botId) {
    return task.botId === botId;
  }
  const projectId = scope.projectId || null;
  if (!projectId || projectId === BOT_HOME_PROJECT_ID) {
    return false;
  }
  return !task.botId && task.projectId === projectId;
}

export function filterAutomationsForScope(
  automations: ReadonlyArray<Automation>,
  scope: AutomationScope,
): Automation[] {
  const botId = scope.botId || null;
  const projectId = scope.projectId || null;
  if (!botId && (!projectId || projectId === BOT_HOME_PROJECT_ID)) {
    return EMPTY_AUTOMATIONS;
  }
  return automations.filter((a) => isAutomationInScope(a, scope));
}
