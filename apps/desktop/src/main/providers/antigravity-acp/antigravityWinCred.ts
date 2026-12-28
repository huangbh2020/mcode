/**
 * Windows Credential Manager bridge for Antigravity (`gemini:antigravity`).
 *
 * Uses PowerShell + P/Invoke (`advapi32.dll` `CredReadW` / `CredWriteW` /
 * `CredDeleteW`) so Mcode needs no native C++ addon. Secret payloads are
 * exchanged via base64 over stdin/stdout (never in process argv).
 *
 * Performance: compiles the tiny C# P/Invoke helper ONCE into a content-hashed
 * DLL in `os.tmpdir()` and loads it via `Add-Type -Path` on subsequent calls,
 * avoiding repeated `csc.exe` C# compilation + Defender scanning per lookup.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TARGET_NAME = "gemini:antigravity";

const BRIDGE_CS = `
using System;
using System.Runtime.InteropServices;

public static class McodeWinCredBridge {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public uint Flags;
    public uint Type;
    public string TargetName;
    public string Comment;
    public long LastWritten;
    public uint CredentialBlobSize;
    public IntPtr CredentialBlob;
    public uint Persist;
    public uint AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias;
    public string UserName;
  }

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredReadW(string target, uint type, uint flags, out IntPtr credPtr);

  [DllImport("advapi32.dll", SetLastError = true)]
  public static extern void CredFree(IntPtr credPtr);

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredWriteW(ref CREDENTIAL cred, uint flags);

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredDeleteW(string target, uint type, uint flags);

  public static string ReadBase64(string target) {
    IntPtr ptr;
    if (!CredReadW(target, 1, 0, out ptr)) {
      int err = Marshal.GetLastWin32Error();
      if (err == 1168) return "";
      throw new Exception("CredReadW failed with win32 error " + err);
    }
    try {
      var cred = Marshal.PtrToStructure<CREDENTIAL>(ptr);
      if (cred.CredentialBlobSize == 0 || cred.CredentialBlob == IntPtr.Zero) return "";
      byte[] buf = new byte[cred.CredentialBlobSize];
      Marshal.Copy(cred.CredentialBlob, buf, 0, (int)cred.CredentialBlobSize);
      return Convert.ToBase64String(buf);
    } finally {
      CredFree(ptr);
    }
  }

  public static void WriteBase64(string target, string b64) {
    byte[] bytes = Convert.FromBase64String(b64);
    IntPtr blob = Marshal.AllocHGlobal(bytes.Length);
    try {
      Marshal.Copy(bytes, 0, blob, bytes.Length);
      var cred = new CREDENTIAL {
        Flags = 0,
        Type = 1,
        TargetName = target,
        CredentialBlobSize = (uint)bytes.Length,
        CredentialBlob = blob,
        Persist = 2,
        UserName = Environment.UserName
      };
      if (!CredWriteW(ref cred, 0)) {
        throw new Exception("CredWriteW failed with win32 error " + Marshal.GetLastWin32Error());
      }
    } finally {
      Marshal.FreeHGlobal(blob);
    }
  }

  public static void Delete(string target) {
    if (!CredDeleteW(target, 1, 0)) {
      int err = Marshal.GetLastWin32Error();
      if (err == 1168) return;
      throw new Exception("CredDeleteW failed with win32 error " + err);
    }
  }
}
`.trim();

const BRIDGE_HASH = createHash("sha256").update(BRIDGE_CS).digest("hex").slice(0, 12);
const CACHED_DLL_PATH = join(tmpdir(), `mcode-wincred-bridge-${BRIDGE_HASH}.dll`);

function psSingleQuote(value: string): string {
  return value.replace(/'/g, "''");
}

function buildFastScript(dllPath: string, actionLine: string): string {
  return `$ErrorActionPreference = 'Stop'\nAdd-Type -Path '${psSingleQuote(dllPath)}'\n${actionLine}`;
}

function buildCompileAndRunScript(dllPath: string, actionLine: string): string {
  const escapedDll = psSingleQuote(dllPath);
  const tmpDll = psSingleQuote(`${dllPath}.${process.pid}.${Date.now()}.tmp.dll`);
  return `
$ErrorActionPreference = 'Stop'
$dll = '${escapedDll}'
$loaded = $false
if (Test-Path -LiteralPath $dll) {
  try {
    Add-Type -Path $dll
    $loaded = $true
  } catch {
    Remove-Item -LiteralPath $dll -Force -ErrorAction SilentlyContinue
  }
}
if (-not $loaded) {
  $src = @"
${BRIDGE_CS}
"@
  $tmp = '${tmpDll}'
  try {
    Add-Type -TypeDefinition $src -OutputAssembly $tmp -OutputType Library
    try {
      Move-Item -LiteralPath $tmp -Destination $dll -Force -ErrorAction Stop
      Add-Type -Path $dll
    } catch {
      if (Test-Path -LiteralPath $dll) {
        Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
        Add-Type -Path $dll
      } else {
        Add-Type -Path $tmp
      }
    }
  } catch {
    Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
    Add-Type -TypeDefinition $src
  }
}
${actionLine}
`.trim();
}

const READ_ACTION = `[Console]::Out.Write([McodeWinCredBridge]::ReadBase64('${TARGET_NAME}'))`;
const WRITE_ACTION = `$b64 = [Console]::In.ReadToEnd().Trim()\n[McodeWinCredBridge]::WriteBase64('${TARGET_NAME}', $b64)`;
const DELETE_ACTION = `[McodeWinCredBridge]::Delete('${TARGET_NAME}')`;

/** Serialize concurrent first-time DLL compiles so parallel callers don't spawn
 *  duplicate `csc.exe` compilations on cold start. */
let coldCompileChain: Promise<void> | null = null;

async function hasCachedDll(): Promise<boolean> {
  try {
    const st = await stat(CACHED_DLL_PATH);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

async function runBridgeAction(actionLine: string, stdinData?: string): Promise<string> {
  if (await hasCachedDll()) {
    try {
      return await runPowerShell(buildFastScript(CACHED_DLL_PATH, actionLine), stdinData);
    } catch (err) {
      // Only fall back to recompile if the cached DLL itself disappeared or failed
      // to load (e.g. AV quarantine or corruption). Real CredReadW/CredWriteW
      // Win32 errors propagate directly without re-running the operation.
      const msg = err instanceof Error ? err.message : String(err);
      if (/Cred(Read|Write|Delete)W failed with win32 error/i.test(msg)) {
        throw err;
      }
      await unlink(CACHED_DLL_PATH).catch(() => {});
    }
  }

  // Wait if another call is already compiling the DLL; once it finishes, try
  // the fast path instead of invoking csc.exe a second time.
  if (coldCompileChain) {
    await coldCompileChain.catch(() => {});
    if (await hasCachedDll()) {
      return runPowerShell(buildFastScript(CACHED_DLL_PATH, actionLine), stdinData);
    }
  }

  let releaseCompile!: () => void;
  coldCompileChain = new Promise<void>((resolve) => {
    releaseCompile = resolve;
  });
  try {
    return await runPowerShell(buildCompileAndRunScript(CACHED_DLL_PATH, actionLine), stdinData);
  } finally {
    coldCompileChain = null;
    releaseCompile();
  }
}

function runPowerShell(script: string, stdinData?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
      { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
    );
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("Windows Credential Manager operation timed out"));
    }, 10_000);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => {
      stdout += d;
    });
    child.stderr.on("data", (d: string) => {
      stderr += d;
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(stderr.trim() || `PowerShell exited with code ${code}`));
        return;
      }
      resolve(stdout.trim());
    });

    if (stdinData !== undefined) {
      child.stdin.write(stdinData, "utf8");
    }
    child.stdin.end();
  });
}

/** Read raw `gemini:antigravity` credential blob as base64, or null when not signed in. */
export async function readAntigravityWindowsCredentialBase64(): Promise<string | null> {
  if (process.platform !== "win32") {
    throw new Error("当前仅支持在 Windows 上自动捕获并切换 Google OAuth 凭据快照");
  }
  const b64 = await runBridgeAction(READ_ACTION);
  return b64.length > 0 ? b64 : null;
}

/** Write a saved base64 credential blob back to Windows Credential Manager. */
export async function writeAntigravityWindowsCredentialBase64(b64: string): Promise<void> {
  if (process.platform !== "win32") {
    throw new Error("当前仅支持在 Windows 上切换 Google OAuth 凭据快照");
  }
  await runBridgeAction(WRITE_ACTION, b64);
}

/** Delete the `gemini:antigravity` entry from Windows Credential Manager (no-op if absent). */
export async function deleteAntigravityWindowsCredential(): Promise<void> {
  if (process.platform !== "win32") {
    return;
  }
  await runBridgeAction(DELETE_ACTION);
}

/** Best-effort extract an email hint from a UTF-8 JSON credential payload. */
export function extractEmailHintFromCredentialBase64(b64: string): string | undefined {
  try {
    const text = Buffer.from(b64, "base64").toString("utf8");
    try {
      const parsed = JSON.parse(text) as { id_token_email?: unknown };
      if (typeof parsed?.id_token_email === "string" && parsed.id_token_email.includes("@")) {
        return parsed.id_token_email.trim();
      }
    } catch {
      // Fallback to regex scan below if blob isn't plain JSON.
    }
    const match = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.exec(text);
    return match?.[0];
  } catch {
    return undefined;
  }
}
