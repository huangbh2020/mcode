/**
 * mobileAutomationRpc — Automation RPC whitelist for remote/mobile clients
 * (`automation:*`).
 *
 * Mirrors `apps/desktop/src/main/ipc/automation.ts` 1:1 by delegating to the
 * shared core functions so zod validation, session creation, scheduler hooks,
 * and `broadcastAutomationEvent` stay identical across desktop and mobile.
 */
import { IPC } from "@contracts/ipc";
import {
  deleteAutomationCore,
  listAutomationsCore,
  parseAutomationIntentCore,
  restoreAutomationCore,
  runAutomationNowCore,
  saveAutomationCore,
  setAutomationEnabledCore,
} from "@main/ipc/automation.js";
import { registerMobileRpcHandlers, type RpcHandler } from "@main/mobile/mobileRpc.js";

/** Every `automation:*` RPC channel exposed over Remote HTTP RPC (excludes push `automation:event`). */
export const MOBILE_AUTOMATION_RPC_HANDLERS: Record<string, RpcHandler> = {
  [IPC.AUTOMATION_LIST]: () => listAutomationsCore(),
  [IPC.AUTOMATION_SAVE]: (raw) => saveAutomationCore(raw, "mobile"),
  [IPC.AUTOMATION_DELETE]: (raw) => deleteAutomationCore(raw),
  [IPC.AUTOMATION_RESTORE]: (raw) => restoreAutomationCore(raw),
  [IPC.AUTOMATION_SET_ENABLED]: (raw) => setAutomationEnabledCore(raw),
  [IPC.AUTOMATION_RUN_NOW]: (raw) => runAutomationNowCore(raw),
  [IPC.AUTOMATION_PARSE_INTENT]: (raw) => parseAutomationIntentCore(raw),
};

let registered = false;

/** Register all `automation:*` handlers into the mobile RPC dispatch table (idempotent). */
export function registerMobileAutomationRpc(): void {
  if (registered) return;
  registered = true;
  registerMobileRpcHandlers(MOBILE_AUTOMATION_RPC_HANDLERS);
}
