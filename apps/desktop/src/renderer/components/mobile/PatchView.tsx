/**
 * PatchView — colored line rendering of a unified git patch for the mobile
 * shell, with sticky line numbers and optional word wrap.
 */
import { cn } from "@renderer/lib/cn.js";

export type PatchRow =
  | { kind: "hunk"; label: string }
  | { kind: "add"; text: string; newNo: number }
  | { kind: "del"; text: string; oldNo: number }
  | { kind: "ctx"; text: string; oldNo: number; newNo: number };

export function parsePatch(patch: string): PatchRow[] {
  const rows: PatchRow[] = [];
  let inHunk = false;
  let oldNo = 0;
  let newNo = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) {
      inHunk = true;
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (m) {
        oldNo = Number(m[1]) - 1;
        newNo = Number(m[2]) - 1;
      }
      rows.push({ kind: "hunk", label: line });
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("+")) {
      rows.push({ kind: "add", text: line.slice(1), newNo: ++newNo });
    } else if (line.startsWith("-")) {
      rows.push({ kind: "del", text: line.slice(1), oldNo: ++oldNo });
    } else if (line.startsWith(" ") || line === "") {
      rows.push({ kind: "ctx", text: line.slice(1), oldNo: ++oldNo, newNo: ++newNo });
    }
  }
  return rows;
}

export function PatchRows({ rows, wrap = false }: { rows: PatchRow[]; wrap?: boolean }) {
  return (
    <div className="pb-safe-3 min-h-0 flex-1 overflow-auto py-1 font-mono text-[11px] leading-[1.5]">
      {rows.map((r, i) =>
        r.kind === "hunk" ? (
          <div key={i} className="select-none bg-surface-muted/70 px-2 py-0.5 text-[10.5px] text-content-subtle">
            {r.label}
          </div>
        ) : (
          <div
            key={i}
            className={cn(
              "flex items-start",
              wrap ? "whitespace-pre-wrap break-words" : "whitespace-pre",
              r.kind === "del"
                ? "bg-red-500/15 text-red-600 dark:text-red-400"
                : r.kind === "add"
                  ? "bg-green-500/15 text-green-600 dark:text-green-400"
                  : "text-content-muted",
            )}
          >
            <span className="sticky left-0 z-[1] flex shrink-0 select-none bg-surface/90 backdrop-blur-[1px]">
              <span className="w-6 pr-0.5 text-right text-[10px] tabular-nums text-content-subtle/70">
                {r.kind !== "add" ? r.oldNo : ""}
              </span>
              <span className="w-6 pr-0.5 text-right text-[10px] tabular-nums text-content-subtle/70">
                {r.kind !== "del" ? r.newNo : ""}
              </span>
              <span className="w-3 text-center text-content-subtle">
                {r.kind === "del" ? "−" : r.kind === "add" ? "+" : " "}
              </span>
            </span>
            <span className="min-w-0 flex-1 pr-2">{r.text || "\u00A0"}</span>
          </div>
        ),
      )}
    </div>
  );
}
