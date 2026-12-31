/**
 * Antigravity (`agy acp`) multi-account store and `--gemini-dir` isolation.
 *
 * - Metadata lives in SQLite `settings` (`antigravity.accounts`,
 *   `antigravity.activeAccountId`).
 * - Secrets (Gemini API keys and captured Windows Google OAuth credential
 *   snapshots) are encrypted via Electron `safeStorage` under
 *   `antigravity.accountSecrets`.
 * - Every non-default account gets an isolated `--gemini-dir` under
 *   `<userData>/antigravity-homes/<accountId>` with its own `settings.json`,
 *   conversations, and brain/annotations, keeping `~/.gemini` untouched.
 */
import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { app, safeStorage } from "electron";
import { BOT_HOME_PROJECT_ID } from "@contracts/bot";
import {
  ANTIGRAVITY_PROJECT_ACCOUNTS_SETTING_KEY,
  type AntigravityAccountListResult,
  type AntigravityAccountPublic,
  type AntigravityAuthMethod,
  type AntigravityGoogleLoginProbeResult,
  type AntigravityLoginState,
  type AntigravitySaveAccountInput,
  type AntigravityStartGoogleLoginInput,
} from "@contracts/ipc";
import { BotRepo } from "@main/store/botRepositories.js";
import { AutomationRepo, SessionRepo, SettingRepo } from "@main/store/repositories.js";
import {
  assertAntigravityCliUsable,
  probeAgyLoginStatus,
  probeAntigravityCliVersion,
  resolveAntigravityExecutableAsync,
} from "@main/lib/antigravityExecutable.js";
import { killProcessTree } from "@main/lib/procTree.js";
import { log } from "@main/lib/logger.js";
import {
  broadcastAutomationChanged,
  broadcastBotUpdated,
  broadcastSessionChanged,
} from "@main/lib/sessionSync.js";
import {
  AGY_APP_DATA_DIR_NAME,
  buildAgyHomeSettingsJson,
  buildAgyIsolatedHomeArgs,
  buildSanitizedAntigravityEnv,
  resolveAgyLoginInvocation,
} from "./antigravityEnv.js";
import {
  credentialsMatchSameAccount,
  deleteAntigravityWindowsCredential,
  extractEmailHintFromCredentialBase64,
  getWinCredTargetName,
  inferCredentialTargetFromBase64,
  readAntigravityWindowsCredentialBase64,
  writeAntigravityWindowsCredentialBase64,
  type AntigravityWinCredTarget,
} from "./antigravityWinCred.js";
import {
  formatAgyLoginFailure,
  parseAgyLoginAnswer,
  parseAgyLoginLink,
} from "./antigravityLoginParse.js";

export const DEFAULT_ANTIGRAVITY_ACCOUNT_ID = "default";

const ACCOUNTS_KEY = "antigravity.accounts";
const ACTIVE_ACCOUNT_KEY = "antigravity.activeAccountId";
const WIN_CRED_OWNER_KEY = "antigravity.winCredOwnerId";
const WIN_CRED_UNIFIED_OWNER_KEY = "antigravity.winCredUnifiedOwnerId";
const DEFAULT_UNIFIED_SECRET_KEY = `${DEFAULT_ANTIGRAVITY_ACCOUNT_ID}:unified`;
const SECRETS_KEY = "antigravity.accountSecrets";

interface StoredAccountMeta {
  id: string;
  name: string;
  method: Exclude<AntigravityAuthMethod, "default">;
  hint?: string;
  baseUrl?: string;
  gcpProject?: string;
  gcpLocation?: string;
  createdAt: number;
  /**
   * Which Windows Credential Manager slot holds this account's OAuth snapshot:
   *  - `"unified"` (`gemini:antigravity-unified`, agy ≥1.6 `agy login --no-browser`)
   *  - `"legacy"` (`gemini:antigravity`, agy <1.6 `agy acp --login`)
   * Absent on accounts created before dual-slot tracking; inferred from the
   * decrypted payload (`unified === true`) or treated as `"legacy"`.
   */
  credentialTarget?: AntigravityWinCredTarget;
  /**
   * agy ≥1.6 unified-session login: no Windows Credential Manager snapshot
   * exists for this account (agy keeps the OAuth credential inside its own
   * host-wide session store), so credential swapping is a no-op and selecting
   * the account simply records ownership. The host login itself was verified
   * via `agy login --status` at capture time.
   */
  hostSession?: boolean;
}

type SecretMap = Record<string, string>; // accountId → base64(safeStorage encrypted or plain fallback)

let accountRevision = 1;
const profileRevisions = new Map<string, number>();
/** Remember the last account verified/written per Windows Credential Manager
 *  slot so back-to-back turns and `/usage` polls for the SAME OAuth owner skip
 *  spawning `powershell.exe` on every call. Switching away always syncs live tokens back. */
const WIN_CRED_VERIFY_TTL_MS = 10 * 60_000;
let lastVerifiedWinCred: Partial<Record<AntigravityWinCredTarget, { accountId: string; at: number }>> = {};

function invalidateWinCredVerifyCache(target?: AntigravityWinCredTarget): void {
  if (target) {
    delete lastVerifiedWinCred[target];
  } else {
    lastVerifiedWinCred = {};
  }
}

function defaultSecretKey(target: AntigravityWinCredTarget): string {
  return target === "unified" ? DEFAULT_UNIFIED_SECRET_KEY : DEFAULT_ANTIGRAVITY_ACCOUNT_ID;
}

function winCredOwnerKey(target: AntigravityWinCredTarget): string {
  return target === "unified" ? WIN_CRED_UNIFIED_OWNER_KEY : WIN_CRED_OWNER_KEY;
}

function resolveAccountWinCredTarget(
  account: StoredAccountMeta,
  credB64?: string | null,
): AntigravityWinCredTarget {
  if (account.credentialTarget === "unified" || account.credentialTarget === "legacy") {
    return account.credentialTarget;
  }
  if (credB64) {
    return inferCredentialTargetFromBase64(credB64);
  }
  return "legacy";
}

function otherWinCredTarget(target: AntigravityWinCredTarget): AntigravityWinCredTarget {
  return target === "unified" ? "legacy" : "unified";
}

async function resolveHostLoginWinCredTarget(): Promise<AntigravityWinCredTarget> {
  try {
    const exePath = await resolveAntigravityExecutableAsync();
    if (!exePath) return "legacy";
    const version = await probeAntigravityCliVersion(exePath);
    return resolveAgyLoginInvocation(version).modernLogin ? "unified" : "legacy";
  } catch {
    return "legacy";
  }
}

export function getAntigravityAccountRevision(): number {
  return accountRevision;
}

export function getAntigravityProfileRevision(accountId: string): number {
  return profileRevisions.get(accountId) ?? 1;
}

function bumpRevision(): void {
  accountRevision += 1;
}

function bumpProfileRevision(accountId: string): void {
  profileRevisions.set(accountId, (profileRevisions.get(accountId) ?? 1) + 1);
  accountRevision += 1;
}

function encryptSecret(plain: string): string {
  if (safeStorage.isEncryptionAvailable()) {
    return safeStorage.encryptString(plain).toString("base64");
  }
  return Buffer.from(plain, "utf8").toString("base64");
}

function decryptSecret(encoded: string): string | null {
  try {
    const buf = Buffer.from(encoded, "base64");
    if (safeStorage.isEncryptionAvailable()) {
      return safeStorage.decryptString(buf);
    }
    return buf.toString("utf8");
  } catch (err) {
    log.warn(`antigravity account secret decrypt failed: ${(err as Error).message}`);
    return null;
  }
}

function loadStoredAccounts(): StoredAccountMeta[] {
  const raw = SettingRepo.get(ACCOUNTS_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as StoredAccountMeta[]) : [];
  } catch {
    return [];
  }
}

function saveStoredAccounts(accounts: StoredAccountMeta[]): void {
  SettingRepo.set(ACCOUNTS_KEY, JSON.stringify(accounts));
}

function loadSecretMap(): SecretMap {
  const raw = SettingRepo.get(SECRETS_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as SecretMap) : {};
  } catch {
    return {};
  }
}

function saveSecretMap(map: SecretMap): void {
  SettingRepo.set(SECRETS_KEY, JSON.stringify(map));
}

function maskApiKey(key: string): string {
  const trimmed = key.trim();
  if (trimmed.length <= 6) return "••••";
  return `••••${trimmed.slice(-4)}`;
}

function defaultAccountEntry(): AntigravityAccountPublic {
  return {
    id: DEFAULT_ANTIGRAVITY_ACCOUNT_ID,
    name: "Default",
    method: "default",
    hint: "~/.gemini",
    createdAt: 0,
  };
}

function loadProjectAccountsMap(): Record<string, string> {
  const raw = SettingRepo.get(ANTIGRAVITY_PROJECT_ACCOUNTS_SETTING_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [projectId, accountId] of Object.entries(parsed)) {
      if (typeof accountId === "string" && accountId.trim()) {
        out[projectId] = accountId.trim();
      }
    }
    return out;
  } catch {
    return {};
  }
}

function removeAccountFromProjectAccounts(accountId: string): boolean {
  const current = loadProjectAccountsMap();
  let changed = false;
  const next: Record<string, string> = {};
  for (const [projectId, accId] of Object.entries(current)) {
    if (accId === accountId) {
      changed = true;
    } else {
      next[projectId] = accId;
    }
  }
  if (changed) {
    SettingRepo.set(ANTIGRAVITY_PROJECT_ACCOUNTS_SETTING_KEY, JSON.stringify(next));
  }
  return changed;
}

function isLiveAccountId(
  accountId: string | null | undefined,
  storedAccounts: readonly StoredAccountMeta[],
): accountId is string {
  const trimmed = accountId?.trim();
  if (!trimmed) return false;
  if (trimmed === DEFAULT_ANTIGRAVITY_ACCOUNT_ID) return true;
  return storedAccounts.some((a) => a.id === trimmed);
}

export function getActiveAntigravityAccountId(): string {
  const saved = SettingRepo.get(ACTIVE_ACCOUNT_KEY);
  if (!saved || saved === DEFAULT_ANTIGRAVITY_ACCOUNT_ID) {
    return DEFAULT_ANTIGRAVITY_ACCOUNT_ID;
  }
  const exists = loadStoredAccounts().some((a) => a.id === saved);
  return exists ? saved : DEFAULT_ANTIGRAVITY_ACCOUNT_ID;
}

/** Resolve an optional session-bound account id (and optional project id) to a
 *  live existing profile id, matching the renderer's exact precedence order:
 *  session binding -> real project preference (never `BOT_HOME_PROJECT_ID`)
 *  -> global active account -> `"default"`. */
export function resolveAntigravityAccountId(
  accountId?: string | null,
  projectId?: string | null,
): string {
  const storedAccounts = loadStoredAccounts();
  if (isLiveAccountId(accountId, storedAccounts)) {
    return accountId.trim();
  }
  const pid = projectId?.trim();
  if (pid && pid !== BOT_HOME_PROJECT_ID) {
    const projectPreferred = loadProjectAccountsMap()[pid];
    if (isLiveAccountId(projectPreferred, storedAccounts)) {
      return projectPreferred.trim();
    }
  }
  return getActiveAntigravityAccountId();
}

export function listAntigravityAccounts(): AntigravityAccountListResult {
  const custom: AntigravityAccountPublic[] = loadStoredAccounts().map((a) => ({
    id: a.id,
    name: a.name,
    method: a.method,
    ...(a.hint ? { hint: a.hint } : {}),
    ...(a.baseUrl ? { baseUrl: a.baseUrl } : {}),
    ...(a.gcpProject ? { gcpProject: a.gcpProject } : {}),
    ...(a.gcpLocation ? { gcpLocation: a.gcpLocation } : {}),
    createdAt: a.createdAt,
  }));
  return {
    accounts: [defaultAccountEntry(), ...custom],
    activeAccountId: getActiveAntigravityAccountId(),
  };
}

export function getIsolatedGeminiDir(accountId: string): string {
  return join(app.getPath("userData"), "antigravity-homes", accountId);
}

/** Return the `appDataRoot` directories for every configured Antigravity
 *  account (default `~/.gemini/antigravity-cli` plus all isolated homes). */
export function listAntigravityAppDataRoots(): string[] {
  const roots = [join(homedir(), ".gemini", AGY_APP_DATA_DIR_NAME)];
  for (const a of loadStoredAccounts()) {
    roots.push(join(getIsolatedGeminiDir(a.id), AGY_APP_DATA_DIR_NAME));
  }
  return roots;
}

/**
 * Re-entrant same-account shared / cross-account exclusive credential gate.
 *
 * Windows stores only one global `gemini:antigravity` credential slot, so two
 * DIFFERENT OAuth accounts must never overlap while spawning `agy`. However,
 * concurrent operations for the **SAME** `accountId` (e.g. a Bot coordinator
 * wakeup, a Worker turn, and a background `/usage` probe all using the same
 * account) share the exact same credential and do NOT conflict — serializing
 * them behind a strict mutex caused 49s+ `/usage` stalls and delayed Bot
 * wakeups whenever two same-account calls overlapped.
 *
 * Semantics (strict FIFO to prevent starvation):
 *  - `runExclusive(fn)`: waits until idle, runs alone (account switch / delete).
 *  - `runShared(accountId, ensureOnce, fn)`: joins an active shared epoch for
 *    the same `accountId` (when no waiter is queued ahead), awaits the epoch's
 *    single `ensureOnce()` check, and runs `fn` concurrently with peers on the
 *    same account. Different accounts wait for the active epoch to drain before
 *    starting their own epoch.
 */
export interface AntigravityCredentialGate {
  runExclusive: <T>(fn: () => Promise<T>) => Promise<T>;
  runShared: <T>(
    accountId: string,
    ensureOnce: () => Promise<void>,
    fn: () => Promise<T>,
  ) => Promise<T>;
}

export function createAntigravityCredentialGate(): AntigravityCredentialGate {
  type Waiter =
    | { kind: "exclusive"; start: () => void }
    | { kind: "shared"; accountId: string; ensureOnce: () => Promise<void>; start: (ready: Promise<void>) => void };

  let mode: "idle" | "exclusive" | "shared" = "idle";
  let sharedAccountId: string | null = null;
  let sharedCount = 0;
  let sharedReady: Promise<void> | null = null;
  const waiters: Waiter[] = [];

  const pump = (): void => {
    if (mode !== "idle" || waiters.length === 0) return;
    const head = waiters.shift()!;
    if (head.kind === "exclusive") {
      mode = "exclusive";
      head.start();
      return;
    }
    mode = "shared";
    sharedAccountId = head.accountId;
    const ready = Promise.resolve().then(() => head.ensureOnce());
    // Prevent unhandled rejection noise if the epoch's own waiters observe it later.
    ready.catch(() => undefined);
    sharedReady = ready;

    const batch: Array<Extract<Waiter, { kind: "shared" }>> = [head];
    while (waiters.length > 0) {
      const next = waiters[0]!;
      if (next.kind === "shared" && next.accountId === head.accountId) {
        batch.push(waiters.shift() as Extract<Waiter, { kind: "shared" }>);
      } else {
        break;
      }
    }
    sharedCount = batch.length;
    for (const w of batch) {
      w.start(ready);
    }
  };

  const releaseShared = (): void => {
    sharedCount -= 1;
    if (sharedCount <= 0) {
      sharedCount = 0;
      sharedAccountId = null;
      sharedReady = null;
      mode = "idle";
      pump();
    }
  };

  return {
    runExclusive<T>(fn: () => Promise<T>): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        const execute = () => {
          Promise.resolve()
            .then(fn)
            .then(resolve, reject)
            .finally(() => {
              mode = "idle";
              pump();
            });
        };
        if (mode === "idle" && waiters.length === 0) {
          mode = "exclusive";
          execute();
        } else {
          waiters.push({ kind: "exclusive", start: execute });
        }
      });
    },

    runShared<T>(
      accountId: string,
      ensureOnce: () => Promise<void>,
      fn: () => Promise<T>,
    ): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        const execute = (ready: Promise<void>) => {
          ready
            .then(() => fn())
            .then(resolve, reject)
            .finally(() => {
              releaseShared();
            });
        };
        if (mode === "shared" && sharedAccountId === accountId && sharedReady && waiters.length === 0) {
          sharedCount += 1;
          execute(sharedReady);
          return;
        }
        if (mode === "idle" && waiters.length === 0) {
          mode = "shared";
          sharedAccountId = accountId;
          sharedCount = 1;
          const ready = Promise.resolve().then(() => ensureOnce());
          ready.catch(() => undefined);
          sharedReady = ready;
          execute(ready);
          return;
        }
        waiters.push({ kind: "shared", accountId, ensureOnce, start: execute });
      });
    },
  };
}

const credentialGate = createAntigravityCredentialGate();

/** Exclusive Windows Credential Manager lock for mutating operations (account
 *  switch, capture, delete) so no concurrent `agy` launch observes half-swapped
 *  credentials. */
export function withAntigravityCredentialLock<T>(fn: () => Promise<T>): Promise<T> {
  return credentialGate.runExclusive(fn);
}

function getWinCredOwnerId(target: AntigravityWinCredTarget = "legacy"): string {
  const saved = SettingRepo.get(winCredOwnerKey(target));
  if (saved) return saved;
  if (target === "unified") {
    // Existing pre-1.6 activeAccountId must NOT claim ownership of the new
    // unified slot — default owns it until a unified account is explicitly saved.
    return DEFAULT_ANTIGRAVITY_ACCOUNT_ID;
  }
  const activeId = getActiveAntigravityAccountId();
  if (activeId === DEFAULT_ANTIGRAVITY_ACCOUNT_ID) return DEFAULT_ANTIGRAVITY_ACCOUNT_ID;
  const active = loadStoredAccounts().find((a) => a.id === activeId);
  if (active?.credentialTarget === "unified") return DEFAULT_ANTIGRAVITY_ACCOUNT_ID;
  return activeId;
}

function setWinCredOwnerId(accountId: string, target: AntigravityWinCredTarget = "legacy"): void {
  SettingRepo.set(winCredOwnerKey(target), accountId);
  lastVerifiedWinCred[target] = { accountId, at: Date.now() };
}

/** Persist any refreshed token from live Windows Credential Manager back into
 *  `secrets[ownerId]` ONLY when we can positively verify it belongs to the same
 *  OAuth account and credential slot (preventing silent cross-account overwrites). */
async function syncLiveCredentialBackToOAuthOwner(
  secrets: SecretMap,
  ownerId: string,
  target: AntigravityWinCredTarget = "legacy",
): Promise<void> {
  if (process.platform !== "win32" || ownerId === DEFAULT_ANTIGRAVITY_ACCOUNT_ID) return;
  const owner = loadStoredAccounts().find((a) => a.id === ownerId);
  if (!owner || owner.method !== "oauth-personal") return;
  try {
    const existing = secrets[ownerId] ? decryptSecret(secrets[ownerId]!) : null;
    if (!existing) return;
    if (resolveAccountWinCredTarget(owner, existing) !== target) {
      log.warn(
        `antigravity: skipping live credential sync back to ${ownerId} (slot mismatch: expected ${target})`,
      );
      return;
    }
    const liveB64 = await readAntigravityWindowsCredentialBase64(target);
    if (!liveB64 || liveB64 === existing) return;
    if (!credentialsMatchSameAccount(existing, liveB64, owner.hint)) {
      log.warn(
        `antigravity: skipping live credential sync back to ${ownerId} (identity mismatch or unverifiable)`,
      );
      return;
    }
    secrets[ownerId] = encryptSecret(liveB64);
    saveSecretMap(secrets);
  } catch (err) {
    log.warn(`antigravity sync live oauth credential failed: ${(err as Error).message}`);
  }
}

/** Snapshot the host's `default` Windows Credential Manager entry before an
 *  `oauth-personal` account overwrites that slot.
 *  MUST only run when `prevOwnerId === DEFAULT_ANTIGRAVITY_ACCOUNT_ID` so we
 *  never snapshot another OAuth account's credential into `default`. */
async function snapshotDefaultWindowsCredentialIfNeeded(
  secrets: SecretMap,
  prevOwnerId: string,
  target: AntigravityWinCredTarget = "legacy",
): Promise<void> {
  if (process.platform !== "win32") return;
  if (prevOwnerId !== DEFAULT_ANTIGRAVITY_ACCOUNT_ID) {
    return;
  }
  const key = defaultSecretKey(target);
  try {
    const currentB64 = await readAntigravityWindowsCredentialBase64(target);
    if (currentB64) {
      secrets[key] = encryptSecret(currentB64);
      saveSecretMap(secrets);
    } else if (key in secrets) {
      delete secrets[key];
      saveSecretMap(secrets);
    }
  } catch (err) {
    log.warn(`antigravity default credential snapshot failed (${getWinCredTargetName(target)}): ${(err as Error).message}`);
  }
}

/** Restore the snapshotted `default` Windows Credential Manager entry when
 *  switching back to `default` (or clear a stale OAuth entry if `default` had none). */
async function restoreDefaultWindowsCredential(
  prevOwnerId?: string,
  target: AntigravityWinCredTarget = "legacy",
): Promise<void> {
  if (process.platform !== "win32") return;
  const resolvedPrevOwner = prevOwnerId ?? getWinCredOwnerId(target);
  const secrets = loadSecretMap();
  const enc = secrets[defaultSecretKey(target)];
  const credB64 = enc ? decryptSecret(enc) : null;
  if (credB64) {
    await writeAntigravityWindowsCredentialBase64(credB64, target);
  } else if (resolvedPrevOwner !== DEFAULT_ANTIGRAVITY_ACCOUNT_ID) {
    await deleteAntigravityWindowsCredential(target);
  }
}

async function restoreDefaultSlotIfOwned(
  secrets: SecretMap,
  slot: AntigravityWinCredTarget,
): Promise<void> {
  const ownerId = getWinCredOwnerId(slot);
  if (ownerId === DEFAULT_ANTIGRAVITY_ACCOUNT_ID) return;
  await syncLiveCredentialBackToOAuthOwner(secrets, ownerId, slot);
  await restoreDefaultWindowsCredential(ownerId, slot);
  setWinCredOwnerId(DEFAULT_ANTIGRAVITY_ACCOUNT_ID, slot);
}

/** Ensure Windows Credential Manager matches `targetId` in the appropriate slot
 *  (`gemini:antigravity-unified` for agy ≥1.6 accounts, `gemini:antigravity`
 *  for legacy accounts). Must only be called inside `withAntigravityCredentialLock`
 *  or `credentialGate`. */
async function ensureWindowsCredentialForAccountUnlocked(targetId: string): Promise<void> {
  if (process.platform !== "win32") return;

  if (targetId === DEFAULT_ANTIGRAVITY_ACCOUNT_ID) {
    const unifiedOwner = getWinCredOwnerId("unified");
    const legacyOwner = getWinCredOwnerId("legacy");
    if (
      unifiedOwner !== DEFAULT_ANTIGRAVITY_ACCOUNT_ID ||
      legacyOwner !== DEFAULT_ANTIGRAVITY_ACCOUNT_ID
    ) {
      const secrets = loadSecretMap();
      if (unifiedOwner !== DEFAULT_ANTIGRAVITY_ACCOUNT_ID) {
        await restoreDefaultSlotIfOwned(secrets, "unified");
      }
      if (legacyOwner !== DEFAULT_ANTIGRAVITY_ACCOUNT_ID) {
        await restoreDefaultSlotIfOwned(secrets, "legacy");
      }
      return;
    }

    const hostSlot = await resolveHostLoginWinCredTarget();
    const verified = lastVerifiedWinCred[hostSlot];
    if (
      verified &&
      verified.accountId === DEFAULT_ANTIGRAVITY_ACCOUNT_ID &&
      Date.now() - verified.at < WIN_CRED_VERIFY_TTL_MS
    ) {
      return;
    }
    const secrets = loadSecretMap();
    const key = defaultSecretKey(hostSlot);
    const defaultEnc = secrets[key];
    const defaultCred = defaultEnc ? decryptSecret(defaultEnc) : null;
    if (defaultCred) {
      const liveB64 = await readAntigravityWindowsCredentialBase64(hostSlot).catch(() => null);
      if (!liveB64 || !credentialsMatchSameAccount(defaultCred, liveB64)) {
        await writeAntigravityWindowsCredentialBase64(defaultCred, hostSlot);
      } else if (liveB64 !== defaultCred) {
        secrets[key] = encryptSecret(liveB64);
        saveSecretMap(secrets);
      }
    }
    setWinCredOwnerId(DEFAULT_ANTIGRAVITY_ACCOUNT_ID, hostSlot);
    return;
  }

  const target = loadStoredAccounts().find((a) => a.id === targetId);
  if (!target || target.method !== "oauth-personal") {
    return;
  }

  const secrets = loadSecretMap();
  const enc = secrets[target.id];
  const credB64 = enc ? decryptSecret(enc) : null;
  if (!credB64) {
    if (target.hostSession === true) {
      // Host-level unified session account (agy ≥1.6): there is no snapshot to
      // write into Windows Credential Manager — agy reads its own host-wide
      // session store. Sync the previous owner's live token back, then just
      // record ownership so back-to-back turns skip redundant work.
      const slot = target.credentialTarget ?? "unified";
      const currentOwnerId = getWinCredOwnerId(slot);
      if (currentOwnerId !== target.id) {
        if (currentOwnerId === DEFAULT_ANTIGRAVITY_ACCOUNT_ID) {
          await snapshotDefaultWindowsCredentialIfNeeded(secrets, currentOwnerId, slot);
        } else {
          await syncLiveCredentialBackToOAuthOwner(secrets, currentOwnerId, slot);
        }
        setWinCredOwnerId(target.id, slot);
      }
      return;
    }
    throw new Error("无法读取该 Google 账号的已保存凭据，请删除后重新捕获");
  }

  const slot = resolveAccountWinCredTarget(target, credB64);
  const otherSlot = otherWinCredTarget(slot);
  if (slot === "legacy" && getWinCredOwnerId(otherSlot) !== DEFAULT_ANTIGRAVITY_ACCOUNT_ID) {
    // Switching to a legacy account must not leave another account active in
    // the unified slot (agy ≥1.6 reads unified).
    await restoreDefaultSlotIfOwned(secrets, otherSlot);
  }

  const currentOwnerId = getWinCredOwnerId(slot);
  if (currentOwnerId === target.id) {
    const verified = lastVerifiedWinCred[slot];
    if (
      verified &&
      verified.accountId === target.id &&
      Date.now() - verified.at < WIN_CRED_VERIFY_TTL_MS
    ) {
      return;
    }
    const liveB64 = await readAntigravityWindowsCredentialBase64(slot).catch(() => null);
    if (!liveB64 || !credentialsMatchSameAccount(credB64, liveB64, target.hint)) {
      await writeAntigravityWindowsCredentialBase64(credB64, slot);
    } else if (liveB64 !== credB64) {
      secrets[target.id] = encryptSecret(liveB64);
      saveSecretMap(secrets);
    }
    setWinCredOwnerId(target.id, slot);
    return;
  }

  if (currentOwnerId === DEFAULT_ANTIGRAVITY_ACCOUNT_ID) {
    await snapshotDefaultWindowsCredentialIfNeeded(secrets, currentOwnerId, slot);
  } else {
    await syncLiveCredentialBackToOAuthOwner(secrets, currentOwnerId, slot);
  }
  await writeAntigravityWindowsCredentialBase64(credB64, slot);
  setWinCredOwnerId(target.id, slot);
}

/** Switch the active Antigravity account (globally or bound to a specific `sessionId`).
 *  For saved Google OAuth snapshots, writes the captured credential to Windows Credential Manager. */
export async function selectAntigravityAccount(
  accountId: string,
  sessionId?: string,
): Promise<{ ok: boolean; activeAccountId: string; sessionId?: string; error?: string }> {
  return withAntigravityCredentialLock(async () => {
    const prevActiveId = getActiveAntigravityAccountId();

    if (accountId !== DEFAULT_ANTIGRAVITY_ACCOUNT_ID) {
      const target = loadStoredAccounts().find((a) => a.id === accountId);
      if (!target) {
        return { ok: false, activeAccountId: prevActiveId, error: "账号不存在" };
      }
    }

    try {
      await ensureWindowsCredentialForAccountUnlocked(accountId);
    } catch (err) {
      return {
        ok: false,
        activeAccountId: prevActiveId,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    if (sessionId) {
      const sess = SessionRepo.get(sessionId);
      if (sess) {
        SessionRepo.updateSettings(sessionId, { antigravityAccountId: accountId });
        const updated = SessionRepo.get(sessionId);
        if (updated) broadcastSessionChanged(updated);
      }
      bumpRevision();
      return { ok: true, activeAccountId: accountId, sessionId };
    }

    SettingRepo.set(ACTIVE_ACCOUNT_KEY, accountId);
    bumpRevision();
    return { ok: true, activeAccountId: accountId };
  });
}

/** Add or update an API-key or GCP/Vertex AI isolated account. */
export function saveAntigravityAccount(
  input: AntigravitySaveAccountInput,
): { ok: boolean; account?: AntigravityAccountPublic; authChanged?: boolean; error?: string } {
  const name = input.name.trim();
  if (!name) return { ok: false, error: "请输入账号名称" };

  const accounts = loadStoredAccounts();
  const existingIdx = input.id ? accounts.findIndex((a) => a.id === input.id) : -1;
  const prev = existingIdx >= 0 ? accounts[existingIdx] : undefined;
  const id = prev ? prev.id : randomUUID();

  if (input.method === "gemini-api-key") {
    const apiKey = input.apiKey?.trim();
    if (!apiKey && !prev) {
      return { ok: false, error: "请输入 Gemini API Key" };
    }
    let apiKeyChanged = false;
    if (apiKey) {
      const secrets = loadSecretMap();
      const prevKey = prev && secrets[id] ? decryptSecret(secrets[id]!) : null;
      apiKeyChanged = !prev || prevKey !== apiKey;
      if (apiKeyChanged) {
        secrets[id] = encryptSecret(apiKey);
        saveSecretMap(secrets);
      }
    }
    const baseUrl = input.baseUrl?.trim() || undefined;
    const authChanged =
      !prev ||
      prev.method !== "gemini-api-key" ||
      apiKeyChanged ||
      prev.baseUrl !== baseUrl;
    const meta: StoredAccountMeta = {
      id,
      name,
      method: "gemini-api-key",
      hint: apiKey ? maskApiKey(apiKey) : prev?.hint,
      ...(baseUrl ? { baseUrl } : {}),
      createdAt: prev ? prev.createdAt : Date.now(),
    };
    if (existingIdx >= 0) accounts[existingIdx] = meta;
    else accounts.push(meta);
    saveStoredAccounts(accounts);
    if (authChanged) bumpProfileRevision(id);
    return { ok: true, account: meta, authChanged };
  }

  // agent-platform (GCP / Vertex AI)
  const gcpProject = input.gcpProject?.trim();
  if (!gcpProject) return { ok: false, error: "请输入 Google Cloud Project ID" };
  const gcpLocation = input.gcpLocation?.trim() || "global";
  const authChanged =
    !prev ||
    prev.method !== "agent-platform" ||
    prev.gcpProject !== gcpProject ||
    (prev.gcpLocation || "global") !== gcpLocation;
  const meta: StoredAccountMeta = {
    id,
    name,
    method: "agent-platform",
    hint: `${gcpProject} (${gcpLocation})`,
    gcpProject,
    gcpLocation,
    createdAt: prev ? prev.createdAt : Date.now(),
  };
  if (existingIdx >= 0) accounts[existingIdx] = meta;
  else accounts.push(meta);
  saveStoredAccounts(accounts);
  if (authChanged) bumpProfileRevision(id);
  return { ok: true, account: meta, authChanged };
}

/** Rename any saved non-default Antigravity account. */
export function renameAntigravityAccount(
  accountId: string,
  rawName: string,
): { ok: boolean; account?: AntigravityAccountPublic; error?: string } {
  if (accountId === DEFAULT_ANTIGRAVITY_ACCOUNT_ID) {
    return { ok: false, error: "内置默认账号不可重命名" };
  }
  const name = rawName.trim();
  if (!name) return { ok: false, error: "请输入账号名称" };
  const accounts = loadStoredAccounts();
  const idx = accounts.findIndex((a) => a.id === accountId);
  if (idx < 0) return { ok: false, error: "账号不存在" };
  const updated: StoredAccountMeta = { ...accounts[idx]!, name };
  accounts[idx] = updated;
  saveStoredAccounts(accounts);
  return { ok: true, account: updated };
}

/** Read cleartext API Key for a saved `gemini-api-key` account (explicit user reveal). */
export function getAntigravityAccountApiKey(accountId: string): string | null {
  const account = loadStoredAccounts().find((a) => a.id === accountId);
  if (!account || account.method !== "gemini-api-key") return null;
  const secrets = loadSecretMap();
  const enc = secrets[accountId];
  return enc ? decryptSecret(enc) : null;
}

/* ════════════════════════ In-app Google OAuth login ════════════════════════ */

const LOGGED_IN_EMAIL_RE = /(?:Logged in as|Authenticated as)\s+([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/i;
const LOGIN_TIMEOUT_MS = 5 * 60_000;
const LOGIN_OUTPUT_TAIL_CHARS = 4_000;
/** Bound the pre-login credential-gate acquisition: a wedged credential
 *  operation (provider turn / account switch) used to hang the login invoke
 *  forever with the UI spinning. Proceeding without the snapshot only risks
 *  the legacy CredMan blob — never worth deadlocking the user's click. */
const LOGIN_GATE_TIMEOUT_MS = 20_000;
/** Same bound for the post-login completion (secret save + ownership swap). */
const COMPLETION_GATE_TIMEOUT_MS = 30_000;

/** Resolve with `timeoutValue()` if `task` hasn't settled within `timeoutMs`. */
function raceWithTimeout<T>(task: Promise<T>, timeoutMs: number, timeoutValue: () => T): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => resolve(timeoutValue()), timeoutMs);
    task.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

interface ActiveGoogleLogin {
  child: ChildProcess;
  cancelled: boolean;
  timedOut: boolean;
  answered: boolean;
  /** agy ≥1.6 `agy login --no-browser` flow (stores credentials in
   *  `gemini:antigravity-unified`; legacy `acp --login` uses `gemini:antigravity`). */
  modernLogin: boolean;
  loginTarget: AntigravityWinCredTarget;
  cliPath: string;
  reauthAccountId?: string;
  capturedUrl?: string;
  tempGeminiDir: string;
  preLoginCredB64: string | null;
  timeoutHandle: ReturnType<typeof setTimeout>;
  emitState: (next: AntigravityLoginState) => void;
}

let activeGoogleLogin: ActiveGoogleLogin | null = null;
let currentLoginState: AntigravityLoginState = { active: false, phase: "idle" };

function suggestNameFromEmail(hint: string | undefined): string {
  if (!hint) return "";
  const at = hint.indexOf("@");
  return at > 0 ? hint.slice(0, at) : "";
}

export function getGoogleAntigravityLoginState(): AntigravityLoginState {
  return currentLoginState;
}

async function restorePreLoginWindowsCredential(
  preLoginCredB64: string | null,
  target: AntigravityWinCredTarget,
): Promise<void> {
  if (process.platform !== "win32") return;
  await withAntigravityCredentialLock(async () => {
    try {
      invalidateWinCredVerifyCache(target);
      if (preLoginCredB64) {
        await writeAntigravityWindowsCredentialBase64(preLoginCredB64, target);
      } else {
        await deleteAntigravityWindowsCredential(target);
      }
    } catch (err) {
      log.warn(
        `antigravity restore pre-login credential failed (${getWinCredTargetName(target)}): ${(err as Error).message}`,
      );
    }
  });
}

/**
 * Launch `agy acp --login` directly from Mcode so users can sign in with Google
 * in-app instead of running CLI commands in an external terminal.
 *
 * Uses a single-instance mutex (`activeGoogleLogin`) to prevent duplicate browser
 * tabs, and snapshots/restores the host credential on cancel or failure.
 */
export async function startGoogleAntigravityLogin(
  input: AntigravityStartGoogleLoginInput,
  callbacks: {
    onStateChange: (state: AntigravityLoginState) => void;
    onAccountSaved?: (accountId: string) => void;
  },
): Promise<{ ok: boolean; started?: boolean; error?: string }> {
  if (process.platform !== "win32") {
    return {
      ok: false,
      error: "当前仅支持在 Windows 上进行应用内 Google 登录与多账号凭据隔离",
    };
  }

  if (activeGoogleLogin) {
    callbacks.onStateChange(currentLoginState);
    return { ok: true, started: false };
  }

  const reauthId = input.reauthAccountId?.trim() || undefined;
  if (reauthId) {
    const target = loadStoredAccounts().find((a) => a.id === reauthId);
    if (!target || target.method !== "oauth-personal") {
      return { ok: false, error: "仅支持对 Google OAuth 账号重新授权" };
    }
  }

  let exePath: string;
  let cliVersion: string | null = null;
  try {
    const usable = await assertAntigravityCliUsable();
    exePath = usable.path;
    cliVersion = usable.version;
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  const { args: baseLoginArgs, modernLogin } = resolveAgyLoginInvocation(cliVersion);
  const loginTarget: AntigravityWinCredTarget = modernLogin ? "unified" : "legacy";
  const loginTargetName = getWinCredTargetName(loginTarget);
  log.info(
    `antigravity google login: starting (agy ${cliVersion ?? "version-unknown"}, mode=${
      modernLogin ? "login --no-browser" : "acp --login"
    }, credTarget=${loginTargetName}, target=${reauthId ?? "new account"})`,
  );

  const preLoginCredB64 = await raceWithTimeout(
    withAntigravityCredentialLock(async () => {
      const prevOwnerId = getWinCredOwnerId(loginTarget);
      const secrets = loadSecretMap();
      if (prevOwnerId === DEFAULT_ANTIGRAVITY_ACCOUNT_ID) {
        await snapshotDefaultWindowsCredentialIfNeeded(secrets, prevOwnerId, loginTarget);
      } else {
        await syncLiveCredentialBackToOAuthOwner(secrets, prevOwnerId, loginTarget);
      }
      invalidateWinCredVerifyCache(loginTarget);
      return readAntigravityWindowsCredentialBase64(loginTarget).catch(() => null);
    }),
    LOGIN_GATE_TIMEOUT_MS,
    () => {
      log.warn(
        `antigravity google login: pre-login credential gate stuck >${LOGIN_GATE_TIMEOUT_MS}ms — proceeding without a snapshot (some other credential operation is not resolving; account switches / turns may also be queued)`,
      );
      return null;
    },
  );

  const tempGeminiDir = await mkdtemp(join(tmpdir(), "mcode-agy-login-"));
  // `agy login` (≥1.6) rejects the isolation flags; only the legacy
  // `acp --login` path isolates the login into the temp home.
  const args = modernLogin
    ? baseLoginArgs
    : [...baseLoginArgs, ...buildAgyIsolatedHomeArgs(tempGeminiDir)];
  const env = buildSanitizedAntigravityEnv(process.env, "oauth-personal");

  const emitState = (next: AntigravityLoginState) => {
    currentLoginState = next;
    callbacks.onStateChange(next);
  };

  emitState({
    active: true,
    phase: "starting",
    ...(reauthId ? { reauthAccountId: reauthId } : {}),
  });

  const child = spawn(exePath, args, {
    cwd: tempGeminiDir,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  log.info(`antigravity google login: spawned (pid=${child.pid ?? "?"}, args=${args.join(" ")})`);

  const session: ActiveGoogleLogin = {
    child,
    cancelled: false,
    timedOut: false,
    answered: false,
    modernLogin,
    loginTarget,
    cliPath: exePath,
    ...(reauthId ? { reauthAccountId: reauthId } : {}),
    tempGeminiDir,
    preLoginCredB64,
    emitState,
    timeoutHandle: setTimeout(() => {
      session.timedOut = true;
      if (child.pid) void killProcessTree(child.pid);
    }, LOGIN_TIMEOUT_MS),
  };
  activeGoogleLogin = session;

  let stdoutHint: string | undefined;
  let capturedUrl: string | undefined;
  let outputTail = "";
  let lineBuf = "";

  const handleOutputChunk = (chunk: string) => {
    outputTail = (outputTail + chunk).slice(-LOGIN_OUTPUT_TAIL_CHARS);
    lineBuf += chunk;
    const lines = lineBuf.split(/\r?\n/);
    lineBuf = lines.pop() ?? "";
    for (const line of lines) {
      if (!capturedUrl) {
        const link = parseAgyLoginLink(line);
        if (link) {
          capturedUrl = link;
          session.capturedUrl = link;
          log.info("antigravity google login: captured OAuth URL");
          emitState({
            active: true,
            phase: "waiting_auth",
            authUrl: capturedUrl,
            ...(reauthId ? { reauthAccountId: reauthId } : {}),
          });
        }
      }
      const emailMatch = LOGGED_IN_EMAIL_RE.exec(line);
      if (emailMatch?.[1]) {
        stdoutHint = emailMatch[1].replace(/[.,;]+$/, "");
      }
    }
    // Also check partial buffer in case the URL wasn't followed by a newline yet.
    if (!capturedUrl) {
      const link = parseAgyLoginLink(lineBuf);
      if (link) {
        capturedUrl = link;
        session.capturedUrl = link;
        log.info("antigravity google login: captured OAuth URL");
        emitState({
          active: true,
          phase: "waiting_auth",
          authUrl: capturedUrl,
          ...(reauthId ? { reauthAccountId: reauthId } : {}),
        });
      }
    }
  };

  child.stdin?.on("error", () => {
    /* ignore broken pipe if agy exits before/during stdin write */
  });
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (d: string) => handleOutputChunk(d));
  child.stderr?.on("data", (d: string) => handleOutputChunk(d));

  child.on("error", async (err) => {
    clearTimeout(session.timeoutHandle);
    if (activeGoogleLogin === session) activeGoogleLogin = null;
    await rm(tempGeminiDir, { recursive: true, force: true }).catch(() => {});
    log.warn(`antigravity google login: spawn failed — ${err.message}`);
    // Emit the final state BEFORE the credential restore: the restore takes the
    // credential gate, which may be wedged — the UI must never wait on it.
    emitState({
      active: false,
      phase: session.cancelled ? "cancelled" : "error",
      ...(reauthId ? { reauthAccountId: reauthId } : {}),
      ...(!session.cancelled ? { error: err.message } : {}),
    });
    void restorePreLoginWindowsCredential(preLoginCredB64, loginTarget);
  });

  child.on("close", async (code) => {
    clearTimeout(session.timeoutHandle);
    if (activeGoogleLogin === session) activeGoogleLogin = null;
    if (lineBuf.trim()) handleOutputChunk("\n");
    await rm(tempGeminiDir, { recursive: true, force: true }).catch(() => {});

    if (session.cancelled) {
      emitState({
        active: false,
        phase: "cancelled",
        ...(reauthId ? { reauthAccountId: reauthId } : {}),
      });
      void restorePreLoginWindowsCredential(preLoginCredB64, loginTarget);
      return;
    }

    if (session.timedOut || code !== 0) {
      const errMsg = session.timedOut
        ? "Google 登录等待超时（5 分钟），请重试。"
        : formatAgyLoginFailure(outputTail, code, { beforeLink: !capturedUrl });
      log.warn(
        `antigravity google login: exited code=${code} timedOut=${session.timedOut} — ${errMsg} | tail=${JSON.stringify(outputTail.slice(-300))}`,
      );
      // Emit BEFORE the credential restore: the restore takes the credential
      // gate and must never delay or swallow the user-visible outcome.
      emitState({
        active: false,
        phase: "error",
        ...(reauthId ? { reauthAccountId: reauthId } : {}),
        error: errMsg,
      });
      void restorePreLoginWindowsCredential(preLoginCredB64, loginTarget);
      return;
    }

    emitState({
      active: true,
      phase: "completing",
      ...(capturedUrl ? { authUrl: capturedUrl } : {}),
      ...(reauthId ? { reauthAccountId: reauthId } : {}),
    });

    const completion = await raceWithTimeout(
      withAntigravityCredentialLock(async (): Promise<
        | { ok: true; savedAccount: AntigravityAccountPublic }
        | { ok: false; error: string }
      > => {
        let credB64: string | null = null;
        let credReadError: string | null = null;
        try {
          credB64 = await readAntigravityWindowsCredentialBase64(loginTarget);
        } catch (err) {
          credReadError = err instanceof Error ? err.message : String(err);
        }

        if (!credB64 && !session.modernLogin) {
          return {
            ok: false,
            error:
              credReadError ?? "浏览器登录已结束，但未检测到写入的 Google OAuth 凭据。",
          };
        }

        let emailHint: string | undefined;
        if (credB64) {
          if (!reauthId && preLoginCredB64 && credB64 === preLoginCredB64) {
            log.warn(
              `antigravity in-app login exited 0 with unchanged ${loginTargetName} credential blob`,
            );
          }
          emailHint = extractEmailHintFromCredentialBase64(credB64) ?? stdoutHint;
        } else {
          // agy ≥1.6 fallback when the unified credential blob is absent from
          // Windows Credential Manager. Verify the host login status instead
          // and save a host-session account (no swappable snapshot).
          const status = await probeAgyLoginStatus(session.cliPath);
          if (!status.signedIn) {
            return {
              ok: false,
              error:
                credReadError ??
                "浏览器登录已结束，但未检测到登录凭据（Windows 凭据管理器无条目，且 `agy login --status` 报告未登录）。请重试。",
            };
          }
          emailHint = status.email ?? stdoutHint;
          log.info(
            `antigravity google login: no ${loginTargetName} credential blob — accepted as host session${
              status.email ? ` (${status.email})` : ""
            }`,
          );
        }

        const secrets = loadSecretMap();
        const accounts = loadStoredAccounts();
        let savedAccount: AntigravityAccountPublic;

        if (reauthId) {
          const idx = accounts.findIndex((a) => a.id === reauthId);
          if (idx < 0) {
            return { ok: false, error: "目标账号已不存在" };
          }
          if (credB64) {
            secrets[reauthId] = encryptSecret(credB64);
          } else {
            // Stale snapshot of the pre-reauth identity must not survive.
            delete secrets[reauthId];
          }
          saveSecretMap(secrets);
          const prev = accounts[idx]!;
          const { hostSession: _prevHostSession, ...rest } = prev;
          const updated: StoredAccountMeta = {
            ...rest,
            credentialTarget: loginTarget,
            hint: emailHint ?? prev.hint ?? "Google OAuth",
            ...(credB64 ? {} : { hostSession: true }),
          };
          accounts[idx] = updated;
          saveStoredAccounts(accounts);
          savedAccount = updated;

          // If reauth migrated the account between legacy and unified slots,
          // release ownership of the old slot back to default.
          const oldSlot = otherWinCredTarget(loginTarget);
          if (getWinCredOwnerId(oldSlot) === reauthId) {
            try {
              await restoreDefaultWindowsCredential(reauthId, oldSlot);
            } catch (err) {
              log.warn(
                `antigravity restore old slot failed after reauth migration: ${(err as Error).message}`,
              );
            }
            setWinCredOwnerId(DEFAULT_ANTIGRAVITY_ACCOUNT_ID, oldSlot);
          }
        } else {
          const id = randomUUID();
          const name = input.name?.trim() || suggestNameFromEmail(emailHint) || "Google";
          if (credB64) {
            secrets[id] = encryptSecret(credB64);
            saveSecretMap(secrets);
          }
          const meta: StoredAccountMeta = {
            id,
            name,
            method: "oauth-personal",
            credentialTarget: loginTarget,
            hint: emailHint ?? "Google OAuth",
            createdAt: Date.now(),
            ...(credB64 ? {} : { hostSession: true }),
          };
          accounts.push(meta);
          saveStoredAccounts(accounts);
          savedAccount = meta;
        }

        setWinCredOwnerId(savedAccount.id, loginTarget);
        if (!reauthId) {
          SettingRepo.set(ACTIVE_ACCOUNT_KEY, savedAccount.id);
        }
        bumpProfileRevision(savedAccount.id);
        return { ok: true, savedAccount };
      }),
      COMPLETION_GATE_TIMEOUT_MS,
      () => ({
        ok: false as const,
        error:
          "Google 登录已完成，但后台凭据操作队列阻塞，未能保存账号（其他 Antigravity 操作可能卡住）。请重启应用后重试。",
      }),
    );

    if (!completion.ok) {
      log.warn(`antigravity google login: completion failed — ${completion.error}`);
      emitState({
        active: false,
        phase: "error",
        ...(reauthId ? { reauthAccountId: reauthId } : {}),
        error: completion.error,
      });
      void restorePreLoginWindowsCredential(preLoginCredB64, loginTarget);
      return;
    }

    const { savedAccount } = completion;
    callbacks.onAccountSaved?.(savedAccount.id);
    emitState({
      active: false,
      phase: "succeeded",
      account: savedAccount,
      ...(reauthId ? { reauthAccountId: reauthId } : {}),
    });
  });

  return { ok: true, started: true };
}

/** Submit the authorization code (or landing callback URL) back to `agy acp --login`. */
export function submitGoogleAntigravityLoginCode(
  rawPasted: string,
): { ok: boolean; error?: string } {
  const session = activeGoogleLogin;
  if (!session || session.cancelled || session.timedOut) {
    return { ok: false, error: "当前没有进行中的 Google 登录流程，请重新发起登录。" };
  }
  if (!session.capturedUrl) {
    return { ok: false, error: "正在等待授权链接生成，请稍后再试。" };
  }
  if (session.answered) {
    return { ok: false, error: "授权码已提交，请等待验证完成。" };
  }
  const answer = parseAgyLoginAnswer(rawPasted);
  if (!answer) {
    return {
      ok: false,
      error: "请粘贴浏览器授权后显示的授权码，或完整的回调页链接（https://antigravity.google/oauth-callback?...）。",
    };
  }
  const stdin = session.child.stdin;
  if (!stdin || stdin.destroyed || !stdin.writable) {
    return { ok: false, error: "登录进程输入通道已关闭，请取消后重新登录。" };
  }

  session.answered = true;
  stdin.end(`${answer}\n`);
  session.emitState({
    active: true,
    phase: "completing",
    authUrl: session.capturedUrl,
    ...(session.reauthAccountId ? { reauthAccountId: session.reauthAccountId } : {}),
  });
  return { ok: true };
}

/** Cancel an in-flight in-app Google login and restore the previous credential. */
export async function cancelGoogleAntigravityLogin(): Promise<{ ok: boolean }> {
  const session = activeGoogleLogin;
  if (!session) {
    currentLoginState = { active: false, phase: "idle" };
    return { ok: true };
  }
  session.cancelled = true;
  clearTimeout(session.timeoutHandle);
  if (session.child.pid) {
    await killProcessTree(session.child.pid).catch(() => {});
  } else {
    session.child.kill();
  }
  return { ok: true };
}

/** Read-only probe of the host machine's currently signed-in `agy` Google OAuth
 *  credential (never exposes raw secret bytes to the renderer). */
export async function probeGoogleAntigravityLogin(): Promise<AntigravityGoogleLoginProbeResult> {
  try {
    const target = await resolveHostLoginWinCredTarget();
    const credB64 = await readAntigravityWindowsCredentialBase64(target);
    if (!credB64) {
      return { ok: true, found: false };
    }
    const hint = extractEmailHintFromCredentialBase64(credB64);
    return { ok: true, found: true, ...(hint ? { hint } : {}) };
  } catch (err) {
    return {
      ok: false,
      found: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Capture the host machine's currently signed-in `agy` Google OAuth credential
 *  and save it as a named switchable account with its own `--gemini-dir`. */
export async function captureGoogleAntigravityAccount(
  rawName: string,
): Promise<{ ok: boolean; account?: AntigravityAccountPublic; error?: string }> {
  const name = rawName.trim();
  if (!name) return { ok: false, error: "请输入账号名称" };

  return withAntigravityCredentialLock(async () => {
    const target = await resolveHostLoginWinCredTarget();
    let credB64: string | null;
    try {
      credB64 = await readAntigravityWindowsCredentialBase64(target);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    if (!credB64) {
      return {
        ok: false,
        error:
          target === "unified"
            ? "未检测到当前本机 agy Google 登录凭据，请先在终端运行 `agy login` 完成登录后再保存。"
            : "未检测到当前本机 agy Google 登录凭据，请先在终端运行 `agy acp --login` 完成登录后再保存。",
      };
    }

    const id = randomUUID();
    const secrets = loadSecretMap();
    secrets[id] = encryptSecret(credB64);
    saveSecretMap(secrets);

    const emailHint = extractEmailHintFromCredentialBase64(credB64);
    const meta: StoredAccountMeta = {
      id,
      name,
      method: "oauth-personal",
      credentialTarget: target,
      hint: emailHint ?? "Google OAuth",
      createdAt: Date.now(),
    };
    const accounts = loadStoredAccounts();
    accounts.push(meta);
    saveStoredAccounts(accounts);

    // Live Windows Credential Manager currently holds this captured credential,
    // so attribute ownership to `id` to prevent subsequent switches from syncing
    // this token back onto an unrelated previous owner.
    setWinCredOwnerId(id, target);
    bumpProfileRevision(id);
    return { ok: true, account: meta };
  });
}

/** Delete a saved account, its encrypted secret, and its isolated home dir. */
export async function deleteAntigravityAccount(
  accountId: string,
): Promise<{ ok: boolean; activeAccountId: string; error?: string }> {
  if (accountId === DEFAULT_ANTIGRAVITY_ACCOUNT_ID) {
    return { ok: false, activeAccountId: getActiveAntigravityAccountId(), error: "内置默认账号不可删除" };
  }

  return withAntigravityCredentialLock(async () => {
    const accounts = loadStoredAccounts();
    const next = accounts.filter((a) => a.id !== accountId);
    if (next.length === accounts.length) {
      return { ok: false, activeAccountId: getActiveAntigravityAccountId(), error: "账号不存在" };
    }
    const wasActive = getActiveAntigravityAccountId() === accountId;
    const ownedSlots: AntigravityWinCredTarget[] = [];
    if (getWinCredOwnerId("unified") === accountId) ownedSlots.push("unified");
    if (getWinCredOwnerId("legacy") === accountId) ownedSlots.push("legacy");
    saveStoredAccounts(next);

    const secrets = loadSecretMap();
    if (accountId in secrets) {
      delete secrets[accountId];
      saveSecretMap(secrets);
    }

    const affectedSessionIds = SessionRepo.clearAntigravityAccountId(accountId);
    for (const sid of affectedSessionIds) {
      const updated = SessionRepo.get(sid);
      if (updated) broadcastSessionChanged(updated);
    }

    const affectedBotIds = BotRepo.clearAntigravityAccountId(accountId);
    for (const bid of affectedBotIds) {
      broadcastBotUpdated(bid);
    }

    const affectedAutomationIds = AutomationRepo.clearAntigravityAccountId(accountId);
    for (const aid of affectedAutomationIds) {
      broadcastAutomationChanged(aid);
    }

    removeAccountFromProjectAccounts(accountId);

    await rm(getIsolatedGeminiDir(accountId), { recursive: true, force: true }).catch(() => {});

    for (const slot of ownedSlots) {
      try {
        await restoreDefaultWindowsCredential(accountId, slot);
      } catch (err) {
        log.warn(
          `antigravity default credential restore failed after delete (${getWinCredTargetName(slot)}): ${(err as Error).message}`,
        );
      }
      setWinCredOwnerId(DEFAULT_ANTIGRAVITY_ACCOUNT_ID, slot);
    }
    if (wasActive) {
      SettingRepo.set(ACTIVE_ACCOUNT_KEY, DEFAULT_ANTIGRAVITY_ACCOUNT_ID);
    }
    bumpProfileRevision(accountId);
    return { ok: true, activeAccountId: getActiveAntigravityAccountId() };
  });
}

export interface AntigravityLaunchContext {
  accountId: string;
  revision: number;
  method: AntigravityAuthMethod;
  /** Isolated `--gemini-dir` path, or null for the host's default `~/.gemini`. */
  geminiDir: string | null;
  /** Full `<geminiDir>/<appDataDir>` root where `conversations/` lives. */
  appDataRoot: string;
  /** Path to `<appDataRoot>/settings.json` when an isolated home is materialized, or null for `default`. */
  settingsPath: string | null;
  /** Extra CLI flags to append to `agy acp` (`--gemini-dir ... --app-data-dir ...`). */
  cliHomeArgs: string[];
  /** Sanitized process env with account-specific auth vars applied. */
  env: NodeJS.ProcessEnv;
}

/** Ensure the target (or active) account's isolated `--gemini-dir` and `settings.json`
 *  are materialized on disk and return the launch flags + sanitized env. */
export async function resolveAntigravityLaunchContext(
  requestedAccountId?: string | null,
  projectId?: string | null,
): Promise<AntigravityLaunchContext> {
  const targetId = resolveAntigravityAccountId(requestedAccountId, projectId);
  const revision = accountRevision;

  if (targetId === DEFAULT_ANTIGRAVITY_ACCOUNT_ID) {
    return {
      accountId: DEFAULT_ANTIGRAVITY_ACCOUNT_ID,
      revision,
      method: "default",
      geminiDir: null,
      appDataRoot: join(homedir(), ".gemini", AGY_APP_DATA_DIR_NAME),
      settingsPath: null,
      cliHomeArgs: [],
      env: buildSanitizedAntigravityEnv(process.env, "default"),
    };
  }

  const account = loadStoredAccounts().find((a) => a.id === targetId);
  if (!account) {
    return {
      accountId: DEFAULT_ANTIGRAVITY_ACCOUNT_ID,
      revision,
      method: "default",
      geminiDir: null,
      appDataRoot: join(homedir(), ".gemini", AGY_APP_DATA_DIR_NAME),
      settingsPath: null,
      cliHomeArgs: [],
      env: buildSanitizedAntigravityEnv(process.env, "default"),
    };
  }

  const geminiDir = getIsolatedGeminiDir(account.id);
  const appDataRoot = join(geminiDir, AGY_APP_DATA_DIR_NAME);
  await mkdir(appDataRoot, { recursive: true });

  const settingsPath = join(appDataRoot, "settings.json");
  const expectedSettings = buildAgyHomeSettingsJson({
    method: account.method,
    gcpProject: account.gcpProject,
    gcpLocation: account.gcpLocation,
  });
  const currentSettings = await readFile(settingsPath, "utf8").catch(() => null);
  if (currentSettings !== expectedSettings) {
    await writeFile(settingsPath, expectedSettings, { encoding: "utf8", mode: 0o600 });
  }

  const overrides: Record<string, string | undefined> = {};
  if (account.method === "gemini-api-key") {
    const secrets = loadSecretMap();
    const enc = secrets[account.id];
    const apiKey = enc ? decryptSecret(enc) : null;
    if (apiKey) overrides["GEMINI_API_KEY"] = apiKey;
    if (account.baseUrl) overrides["GOOGLE_GEMINI_BASE_URL"] = account.baseUrl;
  } else if (account.method === "agent-platform") {
    if (account.gcpProject) overrides["GOOGLE_CLOUD_PROJECT"] = account.gcpProject;
    if (account.gcpLocation) overrides["GOOGLE_CLOUD_LOCATION"] = account.gcpLocation;
  }

  return {
    accountId: account.id,
    revision,
    method: account.method,
    geminiDir,
    appDataRoot,
    settingsPath,
    cliHomeArgs: buildAgyIsolatedHomeArgs(geminiDir),
    env: buildSanitizedAntigravityEnv(process.env, account.method, overrides),
  };
}

export async function resolveActiveAntigravityLaunchContext(): Promise<AntigravityLaunchContext> {
  return resolveAntigravityLaunchContext();
}

/** Ensure Windows Credential Manager matches `accountId` (for OAuth / default)
 *  under the per-account shared credential gate. Same-account callers join an
 *  active epoch without blocking behind in-flight `/usage` or `openHost` calls;
 *  different accounts wait for the active epoch to drain before swapping.
 *  No-op for API-key / GCP accounts. */
export async function ensureAntigravityAccountCredential(
  accountId?: string | null,
): Promise<AntigravityLaunchContext> {
  const ctx = await resolveAntigravityLaunchContext(accountId);
  if (ctx.method === "gemini-api-key" || ctx.method === "agent-platform") {
    return ctx;
  }
  await credentialGate.runShared(
    ctx.accountId,
    () => ensureWindowsCredentialForAccountUnlocked(ctx.accountId),
    async () => undefined,
  );
  return ctx;
}

/** Execute `fn` with `launchCtx` guaranteed to match `accountId`. Concurrent
 *  operations on the **same** account run in parallel after a single credential
 *  verification; operations on a **different** account serialize cleanly so
 *  Windows Credential Manager (`gemini:antigravity`) is never stomped. */
export async function runWithAntigravityAccountContext<T>(
  accountId: string | null | undefined,
  fn: (ctx: AntigravityLaunchContext) => Promise<T>,
): Promise<T> {
  const initialCtx = await resolveAntigravityLaunchContext(accountId);
  if (initialCtx.method === "gemini-api-key" || initialCtx.method === "agent-platform") {
    return fn(initialCtx);
  }
  return credentialGate.runShared(
    initialCtx.accountId,
    () => ensureWindowsCredentialForAccountUnlocked(initialCtx.accountId),
    async () => {
      const ctx = await resolveAntigravityLaunchContext(accountId);
      if (ctx.accountId !== initialCtx.accountId) {
        // Active global account changed while waiting in the queue; re-enter
        // with the resolved explicit accountId (recurses at most once).
        return runWithAntigravityAccountContext(ctx.accountId, fn);
      }
      return fn(ctx);
    },
  );
}
