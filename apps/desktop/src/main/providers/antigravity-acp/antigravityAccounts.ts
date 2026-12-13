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
import type {
  AntigravityAccountListResult,
  AntigravityAccountPublic,
  AntigravityAuthMethod,
  AntigravityGoogleLoginProbeResult,
  AntigravityLoginState,
  AntigravitySaveAccountInput,
  AntigravityStartGoogleLoginInput,
} from "@contracts/ipc";
import { SettingRepo } from "@main/store/repositories.js";
import { assertAntigravityCliUsable } from "@main/lib/antigravityExecutable.js";
import { killProcessTree } from "@main/lib/procTree.js";
import { log } from "@main/lib/logger.js";
import {
  AGY_APP_DATA_DIR_NAME,
  buildAgyHomeSettingsJson,
  buildAgyIsolatedHomeArgs,
  buildSanitizedAntigravityEnv,
} from "./antigravityEnv.js";
import {
  extractEmailHintFromCredentialBase64,
  readAntigravityWindowsCredentialBase64,
  writeAntigravityWindowsCredentialBase64,
} from "./antigravityWinCred.js";
import {
  formatAgyLoginFailure,
  parseAgyLoginAnswer,
  parseAgyLoginLink,
} from "./antigravityLoginParse.js";

export const DEFAULT_ANTIGRAVITY_ACCOUNT_ID = "default";

const ACCOUNTS_KEY = "antigravity.accounts";
const ACTIVE_ACCOUNT_KEY = "antigravity.activeAccountId";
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
}

type SecretMap = Record<string, string>; // accountId → base64(safeStorage encrypted or plain fallback)

let accountRevision = 1;

export function getAntigravityAccountRevision(): number {
  return accountRevision;
}

function bumpRevision(): void {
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

export function getActiveAntigravityAccountId(): string {
  const saved = SettingRepo.get(ACTIVE_ACCOUNT_KEY);
  if (!saved || saved === DEFAULT_ANTIGRAVITY_ACCOUNT_ID) {
    return DEFAULT_ANTIGRAVITY_ACCOUNT_ID;
  }
  const exists = loadStoredAccounts().some((a) => a.id === saved);
  return exists ? saved : DEFAULT_ANTIGRAVITY_ACCOUNT_ID;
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

/** Snapshot the host's `default` Windows Credential Manager entry before an
 *  `oauth-personal` account overwrites `gemini:antigravity`. */
async function snapshotDefaultWindowsCredentialIfNeeded(
  secrets: SecretMap,
  prevActiveId: string,
): Promise<void> {
  if (process.platform !== "win32") return;
  if (prevActiveId !== DEFAULT_ANTIGRAVITY_ACCOUNT_ID && DEFAULT_ANTIGRAVITY_ACCOUNT_ID in secrets) {
    return;
  }
  try {
    const currentB64 = await readAntigravityWindowsCredentialBase64();
    if (currentB64) {
      secrets[DEFAULT_ANTIGRAVITY_ACCOUNT_ID] = encryptSecret(currentB64);
      saveSecretMap(secrets);
    }
  } catch (err) {
    log.warn(`antigravity default credential snapshot failed: ${(err as Error).message}`);
  }
}

/** Restore the snapshotted `default` Windows Credential Manager entry when
 *  switching back to `default`. */
async function restoreDefaultWindowsCredential(): Promise<void> {
  if (process.platform !== "win32") return;
  const secrets = loadSecretMap();
  const enc = secrets[DEFAULT_ANTIGRAVITY_ACCOUNT_ID];
  const credB64 = enc ? decryptSecret(enc) : null;
  if (credB64) {
    await writeAntigravityWindowsCredentialBase64(credB64);
  }
}

/** Switch the active Antigravity account. For saved Google OAuth snapshots,
 *  writes the captured credential back to Windows Credential Manager. */
export async function selectAntigravityAccount(
  accountId: string,
): Promise<{ ok: boolean; activeAccountId: string; error?: string }> {
  const prevActiveId = getActiveAntigravityAccountId();

  if (accountId === DEFAULT_ANTIGRAVITY_ACCOUNT_ID) {
    if (prevActiveId !== DEFAULT_ANTIGRAVITY_ACCOUNT_ID) {
      try {
        await restoreDefaultWindowsCredential();
      } catch (err) {
        return {
          ok: false,
          activeAccountId: prevActiveId,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
    SettingRepo.set(ACTIVE_ACCOUNT_KEY, DEFAULT_ANTIGRAVITY_ACCOUNT_ID);
    bumpRevision();
    return { ok: true, activeAccountId: DEFAULT_ANTIGRAVITY_ACCOUNT_ID };
  }

  const target = loadStoredAccounts().find((a) => a.id === accountId);
  if (!target) {
    return { ok: false, activeAccountId: prevActiveId, error: "账号不存在" };
  }

  if (target.method === "oauth-personal") {
    const secrets = loadSecretMap();
    const enc = secrets[target.id];
    const credB64 = enc ? decryptSecret(enc) : null;
    if (!credB64) {
      return {
        ok: false,
        activeAccountId: prevActiveId,
        error: "无法读取该 Google 账号的已保存凭据，请删除后重新捕获",
      };
    }
    await snapshotDefaultWindowsCredentialIfNeeded(secrets, prevActiveId);
    try {
      await writeAntigravityWindowsCredentialBase64(credB64);
    } catch (err) {
      return {
        ok: false,
        activeAccountId: prevActiveId,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  SettingRepo.set(ACTIVE_ACCOUNT_KEY, target.id);
  bumpRevision();
  return { ok: true, activeAccountId: target.id };
}

/** Add or update an API-key or GCP/Vertex AI isolated account. */
export function saveAntigravityAccount(
  input: AntigravitySaveAccountInput,
): { ok: boolean; account?: AntigravityAccountPublic; error?: string } {
  const name = input.name.trim();
  if (!name) return { ok: false, error: "请输入账号名称" };

  const accounts = loadStoredAccounts();
  const existingIdx = input.id ? accounts.findIndex((a) => a.id === input.id) : -1;
  const id = existingIdx >= 0 ? accounts[existingIdx]!.id : randomUUID();

  if (input.method === "gemini-api-key") {
    const apiKey = input.apiKey?.trim();
    if (!apiKey && existingIdx < 0) {
      return { ok: false, error: "请输入 Gemini API Key" };
    }
    if (apiKey) {
      const secrets = loadSecretMap();
      secrets[id] = encryptSecret(apiKey);
      saveSecretMap(secrets);
    }
    const baseUrl = input.baseUrl?.trim() || undefined;
    const meta: StoredAccountMeta = {
      id,
      name,
      method: "gemini-api-key",
      hint: apiKey ? maskApiKey(apiKey) : accounts[existingIdx]?.hint,
      ...(baseUrl ? { baseUrl } : {}),
      createdAt: existingIdx >= 0 ? accounts[existingIdx]!.createdAt : Date.now(),
    };
    if (existingIdx >= 0) accounts[existingIdx] = meta;
    else accounts.push(meta);
    saveStoredAccounts(accounts);
    if (getActiveAntigravityAccountId() === id) bumpRevision();
    return { ok: true, account: meta };
  }

  // agent-platform (GCP / Vertex AI)
  const gcpProject = input.gcpProject?.trim();
  if (!gcpProject) return { ok: false, error: "请输入 Google Cloud Project ID" };
  const gcpLocation = input.gcpLocation?.trim() || "global";
  const meta: StoredAccountMeta = {
    id,
    name,
    method: "agent-platform",
    hint: `${gcpProject} (${gcpLocation})`,
    gcpProject,
    gcpLocation,
    createdAt: existingIdx >= 0 ? accounts[existingIdx]!.createdAt : Date.now(),
  };
  if (existingIdx >= 0) accounts[existingIdx] = meta;
  else accounts.push(meta);
  saveStoredAccounts(accounts);
  if (getActiveAntigravityAccountId() === id) bumpRevision();
  return { ok: true, account: meta };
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

interface ActiveGoogleLogin {
  child: ChildProcess;
  cancelled: boolean;
  timedOut: boolean;
  answered: boolean;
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

async function restorePreLoginWindowsCredential(preLoginCredB64: string | null): Promise<void> {
  if (process.platform !== "win32" || !preLoginCredB64) return;
  try {
    await writeAntigravityWindowsCredentialBase64(preLoginCredB64);
  } catch (err) {
    log.warn(`antigravity restore pre-login credential failed: ${(err as Error).message}`);
  }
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
    onAccountSaved?: () => void;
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
  try {
    ({ path: exePath } = await assertAntigravityCliUsable());
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  const prevActiveId = getActiveAntigravityAccountId();
  await snapshotDefaultWindowsCredentialIfNeeded(loadSecretMap(), prevActiveId);
  const preLoginCredB64 = await readAntigravityWindowsCredentialBase64().catch(() => null);

  const tempGeminiDir = await mkdtemp(join(tmpdir(), "mcode-agy-login-"));
  const args = ["acp", "--login", ...buildAgyIsolatedHomeArgs(tempGeminiDir)];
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

  const session: ActiveGoogleLogin = {
    child,
    cancelled: false,
    timedOut: false,
    answered: false,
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
    await restorePreLoginWindowsCredential(preLoginCredB64);
    emitState({
      active: false,
      phase: session.cancelled ? "cancelled" : "error",
      ...(reauthId ? { reauthAccountId: reauthId } : {}),
      ...(!session.cancelled ? { error: err.message } : {}),
    });
  });

  child.on("close", async (code) => {
    clearTimeout(session.timeoutHandle);
    if (activeGoogleLogin === session) activeGoogleLogin = null;
    if (lineBuf.trim()) handleOutputChunk("\n");
    await rm(tempGeminiDir, { recursive: true, force: true }).catch(() => {});

    if (session.cancelled) {
      await restorePreLoginWindowsCredential(preLoginCredB64);
      emitState({
        active: false,
        phase: "cancelled",
        ...(reauthId ? { reauthAccountId: reauthId } : {}),
      });
      return;
    }

    if (session.timedOut || code !== 0) {
      await restorePreLoginWindowsCredential(preLoginCredB64);
      const errMsg = session.timedOut
        ? "Google 登录等待超时（5 分钟），请重试。"
        : formatAgyLoginFailure(outputTail, code, { beforeLink: !capturedUrl });
      emitState({
        active: false,
        phase: "error",
        ...(reauthId ? { reauthAccountId: reauthId } : {}),
        error: errMsg,
      });
      return;
    }

    emitState({
      active: true,
      phase: "completing",
      ...(capturedUrl ? { authUrl: capturedUrl } : {}),
      ...(reauthId ? { reauthAccountId: reauthId } : {}),
    });

    let credB64: string | null = null;
    try {
      credB64 = await readAntigravityWindowsCredentialBase64();
    } catch (err) {
      await restorePreLoginWindowsCredential(preLoginCredB64);
      emitState({
        active: false,
        phase: "error",
        ...(reauthId ? { reauthAccountId: reauthId } : {}),
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    if (!credB64) {
      await restorePreLoginWindowsCredential(preLoginCredB64);
      emitState({
        active: false,
        phase: "error",
        ...(reauthId ? { reauthAccountId: reauthId } : {}),
        error: "浏览器登录已结束，但未检测到写入的 Google OAuth 凭据。",
      });
      return;
    }

    const emailHint = extractEmailHintFromCredentialBase64(credB64) ?? stdoutHint;
    const secrets = loadSecretMap();
    const accounts = loadStoredAccounts();
    let savedAccount: AntigravityAccountPublic;

    if (reauthId) {
      const idx = accounts.findIndex((a) => a.id === reauthId);
      if (idx < 0) {
        await restorePreLoginWindowsCredential(preLoginCredB64);
        emitState({ active: false, phase: "error", error: "目标账号已不存在" });
        return;
      }
      secrets[reauthId] = encryptSecret(credB64);
      saveSecretMap(secrets);
      const updated: StoredAccountMeta = {
        ...accounts[idx]!,
        hint: emailHint ?? accounts[idx]!.hint ?? "Google OAuth",
      };
      accounts[idx] = updated;
      saveStoredAccounts(accounts);
      savedAccount = updated;
    } else {
      const id = randomUUID();
      const name = input.name?.trim() || suggestNameFromEmail(emailHint) || "Google";
      secrets[id] = encryptSecret(credB64);
      saveSecretMap(secrets);
      const meta: StoredAccountMeta = {
        id,
        name,
        method: "oauth-personal",
        hint: emailHint ?? "Google OAuth",
        createdAt: Date.now(),
      };
      accounts.push(meta);
      saveStoredAccounts(accounts);
      savedAccount = meta;
    }

    SettingRepo.set(ACTIVE_ACCOUNT_KEY, savedAccount.id);
    bumpRevision();
    callbacks.onAccountSaved?.();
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
    const credB64 = await readAntigravityWindowsCredentialBase64();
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

  let credB64: string | null;
  try {
    credB64 = await readAntigravityWindowsCredentialBase64();
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (!credB64) {
    return {
      ok: false,
      error: "未检测到当前本机 agy Google 登录凭据，请先在终端运行 `agy acp --login` 完成登录后再保存。",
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
    hint: emailHint ?? "Google OAuth",
    createdAt: Date.now(),
  };
  const accounts = loadStoredAccounts();
  accounts.push(meta);
  saveStoredAccounts(accounts);
  return { ok: true, account: meta };
}

/** Delete a saved account, its encrypted secret, and its isolated home dir. */
export async function deleteAntigravityAccount(
  accountId: string,
): Promise<{ ok: boolean; activeAccountId: string; error?: string }> {
  if (accountId === DEFAULT_ANTIGRAVITY_ACCOUNT_ID) {
    return { ok: false, activeAccountId: getActiveAntigravityAccountId(), error: "内置默认账号不可删除" };
  }

  const accounts = loadStoredAccounts();
  const next = accounts.filter((a) => a.id !== accountId);
  if (next.length === accounts.length) {
    return { ok: false, activeAccountId: getActiveAntigravityAccountId(), error: "账号不存在" };
  }
  const wasActive = getActiveAntigravityAccountId() === accountId;
  saveStoredAccounts(next);

  const secrets = loadSecretMap();
  if (accountId in secrets) {
    delete secrets[accountId];
    saveSecretMap(secrets);
  }

  await rm(getIsolatedGeminiDir(accountId), { recursive: true, force: true }).catch(() => {});

  if (wasActive) {
    try {
      await restoreDefaultWindowsCredential();
    } catch (err) {
      log.warn(`antigravity default credential restore failed after delete: ${(err as Error).message}`);
    }
    SettingRepo.set(ACTIVE_ACCOUNT_KEY, DEFAULT_ANTIGRAVITY_ACCOUNT_ID);
    bumpRevision();
  }
  return { ok: true, activeAccountId: getActiveAntigravityAccountId() };
}

export interface AntigravityLaunchContext {
  accountId: string;
  revision: number;
  method: AntigravityAuthMethod;
  /** Isolated `--gemini-dir` path, or null for the host's default `~/.gemini`. */
  geminiDir: string | null;
  /** Full `<geminiDir>/<appDataDir>` root where `conversations/` lives. */
  appDataRoot: string;
  /** Extra CLI flags to append to `agy acp` (`--gemini-dir ... --app-data-dir ...`). */
  cliHomeArgs: string[];
  /** Sanitized process env with account-specific auth vars applied. */
  env: NodeJS.ProcessEnv;
}

/** Ensure the active account's isolated `--gemini-dir` and `settings.json` are
 *  materialized on disk and return the launch flags + sanitized env. */
export async function resolveActiveAntigravityLaunchContext(): Promise<AntigravityLaunchContext> {
  const activeId = getActiveAntigravityAccountId();
  const revision = accountRevision;

  if (activeId === DEFAULT_ANTIGRAVITY_ACCOUNT_ID) {
    return {
      accountId: DEFAULT_ANTIGRAVITY_ACCOUNT_ID,
      revision,
      method: "default",
      geminiDir: null,
      appDataRoot: join(homedir(), ".gemini", AGY_APP_DATA_DIR_NAME),
      cliHomeArgs: [],
      env: buildSanitizedAntigravityEnv(process.env, "default"),
    };
  }

  const account = loadStoredAccounts().find((a) => a.id === activeId);
  if (!account) {
    return {
      accountId: DEFAULT_ANTIGRAVITY_ACCOUNT_ID,
      revision,
      method: "default",
      geminiDir: null,
      appDataRoot: join(homedir(), ".gemini", AGY_APP_DATA_DIR_NAME),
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
    cliHomeArgs: buildAgyIsolatedHomeArgs(geminiDir),
    env: buildSanitizedAntigravityEnv(process.env, account.method, overrides),
  };
}
