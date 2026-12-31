/**
 * Pure (Electron-free) parsing, validation, and failure-formatting helpers for
 * `agy acp --login` Google OAuth flows (modeled after stablyai/orca).
 */

const MAX_AUTH_TEXT_CHARS = 16_384;
const AGY_LOGIN_REDIRECT = "https://antigravity.google/oauth-callback";
const GOOGLE_AUTH_PATHS = new Set(["/o/oauth2/auth", "/o/oauth2/v2/auth"]);
const GOOGLE_AUTH_URL_RE = /https:\/\/accounts\.google\.com\/[^\s"'<>]+/;
const ANSI_ESCAPE_RE = /\x1B\[[0-9;?]*[ -/]*[@-~]|\x1B\][^\x07]*(?:\x07|\x1B\\)/g;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const GO_POST_URL_ERROR_PREFIX = /\bPost "(?:[^"\\\r\n]|\\.)*":\s*/g;
const AGY_ERROR_LINE_RE = /^Error:(?:\s*couldn't log in:)?\s*(.*)$/i;

/**
 * Extract and strictly validate the Google OAuth sign-in URL printed by
 * `agy acp --login` from a line of CLI output.
 */
export function parseAgyLoginLink(line: string): string | null {
  const match = GOOGLE_AUTH_URL_RE.exec(line);
  if (!match) return null;
  const candidate = match[0].trim();
  if (candidate.length > MAX_AUTH_TEXT_CHARS || /\s/.test(candidate) || !URL.canParse(candidate)) {
    return null;
  }
  const url = new URL(candidate);
  const single = (name: string): string =>
    url.searchParams.getAll(name).length === 1 ? (url.searchParams.get(name) ?? "") : "";
  const valid =
    url.origin === "https://accounts.google.com" &&
    GOOGLE_AUTH_PATHS.has(url.pathname) &&
    !url.username &&
    !url.password &&
    !url.hash &&
    single("response_type") === "code" &&
    single("redirect_uri") === AGY_LOGIN_REDIRECT &&
    /^\S{1,512}$/.test(single("state"));
  return valid ? candidate : null;
}

/**
 * Validate what the user pasted back from Google's landing page: either a bare
 * single-line authorization code (no spaces) or the full `antigravity.google`
 * callback URL containing a non-empty `code` query parameter.
 */
export function parseAgyLoginAnswer(pasted: string): string | null {
  const answer = pasted.trim();
  if (!answer || answer.length > MAX_AUTH_TEXT_CHARS) {
    return null;
  }
  for (const char of answer) {
    if (char < " " || char === "\x7f") {
      return null;
    }
  }
  if (!URL.canParse(answer)) {
    return /\s/.test(answer) ? null : answer;
  }
  const url = new URL(answer);
  const code = url.searchParams.get("code")?.trim();
  return `${url.origin}${url.pathname}` === AGY_LOGIN_REDIRECT && Boolean(code) ? answer : null;
}

function sanitizeOutputForMessage(raw: string): string {
  return raw
    .replace(ANSI_ESCAPE_RE, "")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    .replace(/https:\/\/accounts\.google\.com\/[^\s"'<>]+/g, "[redacted]")
    .replace(/https:\/\/antigravity\.google\/oauth-callback[^\s"'<>]*/g, "[redacted]")
    .replace(EMAIL_RE, "[redacted]");
}

/**
 * Translate raw `agy acp --login` stderr/stdout output into a safe, concise
 * user-facing error message when the login process exits non-zero.
 */
export function formatAgyLoginFailure(
  rawOutput: string,
  exitCode: number | null,
  options?: { beforeLink?: boolean },
): string {
  if (rawOutput.includes("SUBSCRIPTION_REQUIRED")) {
    return "当前 Google 账号尚未开通可用的 Antigravity 订阅，请确认订阅状态后重试。";
  }
  if (/unified Google session is active/i.test(rawOutput)) {
    return "本机已有 agy 统一登录会话，旧版登录入口（agy acp --login）已被新版 CLI 停用。请升级 Mcode 后使用新版登录流程，或在终端运行 `agy login` 重新登录。";
  }
  if (/onboarding failed|ineligible/i.test(rawOutput)) {
    return "当前 Google 账号暂不符合 Antigravity 使用资格，请更换账号重试。";
  }
  if (/invalid_grant/i.test(rawOutput)) {
    return "Google 未接受该授权码（可能已过期、重复使用或格式有误），请重新发起登录获取新授权码。";
  }
  if (/access_denied|denied access|cancelled/i.test(rawOutput)) {
    return "未在 Google 页面批准授权，请重新尝试登录。";
  }

  const sanitized = sanitizeOutputForMessage(rawOutput).replace(GO_POST_URL_ERROR_PREFIX, "");
  const lines = sanitized
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (!options?.beforeLink) {
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const m = AGY_ERROR_LINE_RE.exec(lines[i]!);
      if (m?.[1]?.trim()) {
        return `Google 授权失败：${m[1].trim().slice(0, 220)}`;
      }
    }
  } else if (lines[0]) {
    return `无法启动 Google 登录：${lines[0].slice(0, 220)}`;
  }

  return `agy 登录进程异常退出（code ${exitCode ?? "null"}）`;
}
