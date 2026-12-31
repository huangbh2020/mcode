/**
 * IPC handlers for the Antigravity (`agy acp`) Chat Provider:
 * model listing + CLI availability / version status probe.
 */
import type { IpcMain } from "electron";
import { z } from "zod";
import {
  IPC,
  RuntimesClaudeCliSchema,
  type AntigravityCliStatus,
} from "@contracts/ipc";
import {
  invalidateAntigravityExecutableCache,
  MIN_ANTIGRAVITY_CLI_VERSION,
  probeAntigravityCliVersion,
  resolveAntigravityExecutableAsync,
} from "@main/lib/antigravityExecutable.js";
import { awaitShellPathReady } from "@main/lib/shellPath.js";
import { compareVersions } from "@main/lib/claudeExecutable.js";
import {
  getAllCachedAntigravityModels,
  invalidateAntigravityModelsCache,
  listAntigravityModels,
} from "@main/providers/antigravity-acp/antigravityModels.js";
import {
  getAntigravityUsage,
  invalidateAntigravityUsageCache,
} from "@main/providers/antigravity-acp/antigravityUsage.js";
import {
  cancelGoogleAntigravityLogin,
  captureGoogleAntigravityAccount,
  deleteAntigravityAccount,
  getAntigravityAccountApiKey,
  getGoogleAntigravityLoginState,
  listAntigravityAccounts,
  probeGoogleAntigravityLogin,
  renameAntigravityAccount,
  saveAntigravityAccount,
  selectAntigravityAccount,
  startGoogleAntigravityLogin,
  submitGoogleAntigravityLoginCode,
} from "@main/providers/antigravity-acp/antigravityAccounts.js";
import { sendToRenderer } from "@main/window.js";
import { logSlowIpcAsync } from "@main/lib/perfLog.js";
import { invalidateUsageStats } from "@main/lib/usageStats.js";

const SelectAccountSchema = z.object({
  accountId: z.string().min(1),
  sessionId: z.string().min(1).optional(),
});
const DeleteAccountSchema = z.object({ accountId: z.string().min(1) });
const CaptureGoogleSchema = z.object({ name: z.string().min(1) });
const StartGoogleLoginSchema = z.object({
  name: z.string().optional(),
  reauthAccountId: z.string().min(1).optional(),
});
const SubmitGoogleLoginCodeSchema = z.object({
  codeOrUrl: z.string(),
});
const RenameAccountSchema = z.object({
  accountId: z.string().min(1),
  name: z.string().min(1),
});
const GetApiKeySchema = z.object({ accountId: z.string().min(1) });
const SaveAccountSchema = z.object({
  id: z.string().min(1).optional(),
  name: z.string().min(1),
  method: z.enum(["gemini-api-key", "agent-platform"]),
  apiKey: z.string().optional(),
  baseUrl: z.string().optional(),
  gcpProject: z.string().optional(),
  gcpLocation: z.string().optional(),
});

export function registerAntigravityHandlers(ipcMain: IpcMain): void {
  ipcMain.handle(IPC.ANTIGRAVITY_LIST_MODELS, async (_evt, raw) => {
    const force = Boolean(raw && typeof raw === "object" && (raw as { force?: unknown }).force === true);
    const accountId =
      raw && typeof raw === "object" && typeof (raw as { accountId?: unknown }).accountId === "string"
        ? (raw as { accountId: string }).accountId
        : undefined;
    return logSlowIpcAsync(
      IPC.ANTIGRAVITY_LIST_MODELS,
      () => listAntigravityModels(force, accountId),
      (res) => `force=${force ? 1 : 0} count=${res.models.length}`,
    );
  });

  ipcMain.handle(IPC.ANTIGRAVITY_USAGE, async (_evt, raw) => {
    const force = Boolean(raw && typeof raw === "object" && (raw as { force?: unknown }).force === true);
    const accountId =
      raw && typeof raw === "object" && typeof (raw as { accountId?: unknown }).accountId === "string"
        ? (raw as { accountId: string }).accountId
        : undefined;
    return logSlowIpcAsync(
      IPC.ANTIGRAVITY_USAGE,
      () => getAntigravityUsage(force, accountId),
      (res) => `force=${force ? 1 : 0} ok=${res.ok ? 1 : 0}`,
    );
  });

  ipcMain.handle(IPC.ANTIGRAVITY_LIST_ACCOUNTS, () => {
    const res = listAntigravityAccounts();
    return {
      ...res,
      cachedModelsByAccount: getAllCachedAntigravityModels(res.accounts.map((a) => a.id)),
    };
  });

  ipcMain.handle(IPC.ANTIGRAVITY_SELECT_ACCOUNT, async (_evt, raw) => {
    const { accountId, sessionId } = SelectAccountSchema.parse(raw);
    const res = await selectAntigravityAccount(accountId, sessionId);
    if (res.ok && sessionId) invalidateUsageStats();
    return res;
  });

  ipcMain.handle(IPC.ANTIGRAVITY_SAVE_ACCOUNT, (_evt, raw) => {
    const parsed = SaveAccountSchema.parse(raw);
    const res = saveAntigravityAccount(parsed);
    if (res.ok && res.account) {
      invalidateUsageStats();
      if (res.authChanged !== false) {
        invalidateAntigravityModelsCache(res.account.id);
        invalidateAntigravityUsageCache(res.account.id);
      }
    }
    return res;
  });

  ipcMain.handle(IPC.ANTIGRAVITY_CAPTURE_GOOGLE_ACCOUNT, async (_evt, raw) => {
    const { name } = CaptureGoogleSchema.parse(raw);
    const res = await captureGoogleAntigravityAccount(name);
    if (res.ok) invalidateUsageStats();
    return res;
  });

  ipcMain.handle(IPC.ANTIGRAVITY_PROBE_GOOGLE_LOGIN, () => probeGoogleAntigravityLogin());

  ipcMain.handle(IPC.ANTIGRAVITY_START_GOOGLE_LOGIN, async (_evt, raw) => {
    const parsed = StartGoogleLoginSchema.parse(raw ?? {});
    return startGoogleAntigravityLogin(parsed, {
      onStateChange: (state) => {
        sendToRenderer(IPC.ANTIGRAVITY_LOGIN_EVENT, {
          channel: IPC.ANTIGRAVITY_LOGIN_EVENT,
          state,
        });
      },
      onAccountSaved: (accountId) => {
        invalidateAntigravityModelsCache(accountId);
        invalidateAntigravityUsageCache(accountId);
        invalidateUsageStats();
      },
    });
  });

  ipcMain.handle(IPC.ANTIGRAVITY_SUBMIT_GOOGLE_LOGIN_CODE, (_evt, raw) => {
    const { codeOrUrl } = SubmitGoogleLoginCodeSchema.parse(raw);
    return submitGoogleAntigravityLoginCode(codeOrUrl);
  });

  ipcMain.handle(IPC.ANTIGRAVITY_CANCEL_GOOGLE_LOGIN, () => cancelGoogleAntigravityLogin());

  ipcMain.handle(IPC.ANTIGRAVITY_GET_GOOGLE_LOGIN_STATE, () => getGoogleAntigravityLoginState());

  ipcMain.handle(IPC.ANTIGRAVITY_RENAME_ACCOUNT, (_evt, raw) => {
    const { accountId, name } = RenameAccountSchema.parse(raw);
    const res = renameAntigravityAccount(accountId, name);
    if (res.ok) invalidateUsageStats();
    return res;
  });

  ipcMain.handle(IPC.ANTIGRAVITY_GET_API_KEY, (_evt, raw) => {
    const { accountId } = GetApiKeySchema.parse(raw);
    return { apiKey: getAntigravityAccountApiKey(accountId) };
  });

  ipcMain.handle(IPC.ANTIGRAVITY_DELETE_ACCOUNT, async (_evt, raw) => {
    const { accountId } = DeleteAccountSchema.parse(raw);
    const res = await deleteAntigravityAccount(accountId);
    if (res.ok) {
      invalidateAntigravityModelsCache(accountId);
      invalidateAntigravityUsageCache(accountId);
      invalidateUsageStats();
    }
    return res;
  });

  ipcMain.handle(IPC.ANTIGRAVITY_CLI_STATUS, async (_evt, raw): Promise<AntigravityCliStatus> => {
    await awaitShellPathReady();
    const { force } = RuntimesClaudeCliSchema.parse(raw ?? {});
    if (force) invalidateAntigravityExecutableCache();
    const exePath = await resolveAntigravityExecutableAsync();
    if (!exePath) {
      return {
        installed: false,
        minVersion: MIN_ANTIGRAVITY_CLI_VERSION,
        usable: false,
        reason: "not-installed",
      };
    }
    const version = await probeAntigravityCliVersion(exePath, 8_000, force ?? false);
    const tooOld = Boolean(version && compareVersions(version, MIN_ANTIGRAVITY_CLI_VERSION) < 0);
    return {
      installed: true,
      path: exePath,
      ...(version ? { version } : {}),
      minVersion: MIN_ANTIGRAVITY_CLI_VERSION,
      usable: !tooOld,
      ...(tooOld ? { reason: "too-old" as const } : {}),
    };
  });
}
