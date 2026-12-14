import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { clipboard } from "electron";

const execFileAsync = promisify(execFile);

/** Serialize clipboard write/read operations so an immediate paste after copy
 *  never races with an in-flight PowerShell invocation on Windows. */
let pendingOp: Promise<void> = Promise.resolve();

function serialize<T>(fn: () => Promise<T>): Promise<T> {
  const next = pendingOp.then(fn, fn);
  pendingOp = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

function getPowershellExe(): string {
  const sysRoot = process.env.SystemRoot || process.env.WINDIR;
  if (sysRoot) {
    const candidate = join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    if (existsSync(candidate)) return candidate;
  }
  return "powershell.exe";
}

function escapePsSingleQuoted(value: string): string {
  return value.replace(/'/g, "''");
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function unescapeXml(value: string): string {
  return value
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&");
}

async function runPowerShell(script: string): Promise<string> {
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const { stdout } = await execFileAsync(
    getPowershellExe(),
    ["-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
    { timeout: 5000, windowsHide: true, encoding: "utf8" },
  );
  return stdout;
}

/** Fast synchronous probe for whether the OS clipboard currently holds at
 *  least one file reference (never spawns a subprocess). */
export function hasOsClipboardFilesSync(): boolean {
  try {
    if (process.platform === "win32") {
      // On Windows, FileDrop (CF_HDROP) exposes "text/uri-list" in Electron AND
      // populates the Shell's FileNameW buffer with the first file path.
      return (
        clipboard.availableFormats().includes("text/uri-list") &&
        clipboard.readBuffer("FileNameW").length > 0
      );
    }
    if (process.platform === "darwin") {
      return clipboard.readBuffer("NSFilenamesPboardType").length > 0;
    }
    const formats = clipboard.availableFormats();
    return formats.includes("x-special/gnome-copied-files") || formats.includes("text/uri-list");
  } catch {
    return false;
  }
}

/** Wait for any in-flight write, then check whether the OS clipboard holds files. */
export function hasOsClipboardFiles(): Promise<boolean> {
  return serialize(async () => hasOsClipboardFilesSync());
}

/** Write one or more local filesystem paths to the OS clipboard as native file
 *  references so Explorer/Finder/WeChat/ChatComposer/etc. can paste them. */
export function writeFilesToOsClipboard(filePaths: string[]): Promise<void> {
  const resolved = filePaths.map((p) => resolve(p)).filter(Boolean);
  if (resolved.length === 0) return Promise.resolve();

  return serialize(async () => {
    if (process.platform === "win32") {
      const adds = resolved
        .map((p) => `[void]$files.Add('${escapePsSingleQuoted(p)}')`)
        .join("\n");
      const script = [
        "Add-Type -AssemblyName System.Windows.Forms",
        "$files = New-Object System.Collections.Specialized.StringCollection",
        adds,
        "[System.Windows.Forms.Clipboard]::SetFileDropList($files)",
      ].join("\n");
      await runPowerShell(script);
      return;
    }

    if (process.platform === "darwin") {
      const items = resolved.map((p) => `  <string>${escapeXml(p)}</string>`).join("\n");
      const plist = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
        '<plist version="1.0">',
        "<array>",
        items,
        "</array>",
        "</plist>",
      ].join("\n");
      clipboard.writeBuffer("NSFilenamesPboardType", Buffer.from(plist, "utf8"));
      return;
    }

    const uris = resolved.map((p) => pathToFileURL(p).href).join("\n");
    clipboard.writeBuffer("x-special/gnome-copied-files", Buffer.from(`copy\n${uris}`, "utf8"));
  });
}

function parseUriListLines(raw: string): string[] {
  const paths: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (!trimmed.startsWith("file://")) continue;
    try {
      paths.push(fileURLToPath(trimmed));
    } catch {
      // Ignore malformed URI entries.
    }
  }
  return paths;
}

/** Read local file paths currently stored on the OS clipboard. */
export function readFilesFromOsClipboard(options?: {
  allowUriListProbe?: boolean;
}): Promise<string[]> {
  return serialize(async () => {
    const hasFiles =
      hasOsClipboardFilesSync() ||
      Boolean(
        options?.allowUriListProbe &&
          process.platform === "win32" &&
          clipboard.availableFormats().includes("text/uri-list"),
      );
    if (!hasFiles) return [];

    if (process.platform === "win32") {
      const script = [
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
        "Add-Type -AssemblyName System.Windows.Forms",
        "$list = @([System.Windows.Forms.Clipboard]::GetFileDropList())",
        "ConvertTo-Json -InputObject $list -Compress",
      ].join("\n");
      const stdout = (await runPowerShell(script)).trim();
      if (!stdout) return [];
      const parsed: unknown = JSON.parse(stdout);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
    }

    if (process.platform === "darwin") {
      const xml = clipboard.readBuffer("NSFilenamesPboardType").toString("utf8");
      if (!xml) return [];
      const paths: string[] = [];
      for (const match of xml.matchAll(/<string>([\s\S]*?)<\/string>/g)) {
        const val = unescapeXml(match[1].trim());
        if (val) paths.push(val);
      }
      return paths;
    }

    const gnomeBuf = clipboard.readBuffer("x-special/gnome-copied-files");
    if (gnomeBuf.length > 0) {
      const lines = gnomeBuf.toString("utf8").split(/\r?\n/);
      // First line is the action ("copy" or "cut"), followed by file:// URIs.
      return parseUriListLines(lines.slice(1).join("\n"));
    }
    return parseUriListLines(clipboard.read("text/uri-list"));
  });
}
