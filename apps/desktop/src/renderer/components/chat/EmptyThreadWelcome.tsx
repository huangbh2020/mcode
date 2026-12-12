/**
 * Empty-thread welcome — shown in the upper stage above the bottom-docked
 * composer on a fresh thread.
 *
 * Layout:
 *  - Header: project greeting + today's cross-session usage summary.
 *  - Readiness strip: lightweight local CLI availability check so first-time
 *    users immediately know which engines are ready or how to install them.
 *
 * Desktop-only IPCs (`usage.stats`, `runtimes.claudeCli`, `runtimes.codexCli`,
 * `runtimes.piCli`, `antigravity.cliStatus`) are guarded by `isElectron` so the
 * web/mobile shell degrades cleanly without throwing.
 */
import { useEffect, useState } from "react";
import { api } from "@renderer/lib/api.js";
import { isElectron } from "@renderer/lib/platform.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { fmtTokens } from "@renderer/lib/contextWindow.js";
import type {
  AntigravityCliStatus,
  ClaudeCliStatus,
  CodexCliStatus,
  PiCliStatus,
  UsageSummaryStat,
} from "@contracts/ipc";

export interface EmptyThreadWelcomeProps {
  /** Project display name; empty string degrades the title to the plain
   *  "start a new chat" wording. */
  projectName: string;
}

const CLAUDE_INSTALL_CMD = "npm i -g @anthropic-ai/claude-code";
const CODEX_INSTALL_CMD = "npm i -g @openai/codex";
const PI_INSTALL_CMD = "npm i -g @earendil-works/pi-coding-agent";

function CliStatusPill({
  label,
  status,
  installCmd,
  copied,
  onCopy,
}: {
  label: string;
  status: ClaudeCliStatus;
  installCmd: string;
  copied: boolean;
  onCopy: () => void;
}) {
  const { t } = useI18n();
  if (status.usable) {
    return (
      <span
        title={status.version ? `v${status.version}` : undefined}
        className="inline-flex items-center gap-1.5 rounded-full border border-edge bg-surface-subtle/60 px-2.5 py-1 text-content-subtle"
      >
        <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
        <span className="font-medium text-content">{label}</span>
        <span>{t("chatStream.welcome.envReady")}</span>
      </span>
    );
  }
  const cmd = status.reason === "too-old" ? `${installCmd}@latest` : installCmd;
  return (
    <button
      type="button"
      onClick={onCopy}
      title={`${t("chatStream.welcome.copyCmd")}: ${cmd}`}
      className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/35 bg-amber-500/10 px-2.5 py-1 text-amber-300 transition-colors hover:bg-amber-500/20"
    >
      <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />
      <span className="font-medium">{label}</span>
      <span>
        {copied
          ? t("chatStream.welcome.copied")
          : status.reason === "too-old"
            ? t("chatStream.welcome.envNeedUpgrade")
            : `${t("chatStream.welcome.envMissing")} · ${installCmd}`}
      </span>
    </button>
  );
}

export function EmptyThreadWelcome({ projectName }: EmptyThreadWelcomeProps) {
  const { t } = useI18n();
  // Today's cross-session usage summary; null until the RPC resolves (or
  // forever when it failed — the hint line simply stays hidden).
  const [today, setToday] = useState<UsageSummaryStat | null>(null);
  const [claudeCli, setClaudeCli] = useState<ClaudeCliStatus | null>(null);
  const [codexCli, setCodexCli] = useState<CodexCliStatus | null>(null);
  const [piCli, setPiCli] = useState<PiCliStatus | null>(null);
  const [agyCli, setAgyCli] = useState<AntigravityCliStatus | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    if (!isElectron) return;
    let alive = true;
    api.usage
      .stats({ preset: "today" })
      .then((res) => {
        if (alive) setToday(res.summary);
      })
      .catch(() => {
        // Optional chrome — ignore stats failures silently.
      });
    api.runtimes
      .claudeCli({ force: false })
      .then((res) => {
        if (alive) setClaudeCli(res);
      })
      .catch(() => {});
    api.runtimes
      .codexCli({ force: false })
      .then((res) => {
        if (alive) setCodexCli(res);
      })
      .catch(() => {});
    api.runtimes
      .piCli({ force: false })
      .then((res) => {
        if (alive) setPiCli(res);
      })
      .catch(() => {});
    api.antigravity
      .cliStatus({ force: false })
      .then((res) => {
        if (alive) setAgyCli(res);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  const copyCmd = (key: string, cmd: string) => {
    void navigator.clipboard?.writeText(cmd).then(() => {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1800);
    });
  };

  return (
    <div className="flex w-full max-w-lg animate-[home-fade-up_160ms_ease-out] flex-col items-center gap-4">
      {/* Title & today's usage */}
      <div className="flex flex-col items-center gap-1.5 text-center">
        <h2 className="text-2xl font-semibold tracking-tight text-content">
          {projectName
            ? t("chatStream.welcome.withProject", { name: projectName })
            : t("chatStream.welcome.title")}
        </h2>
        {today && today.turns > 0 && (
          <p className="text-xs text-content-subtle">
            {t("chatStream.welcome.todayUsage", {
              turns: today.turns,
              tokens: fmtTokens(today.totalTokens),
            })}
          </p>
        )}
      </div>

      {/* Lightweight engine readiness strip (desktop only) */}
      {isElectron && (claudeCli !== null || codexCli !== null || piCli !== null || agyCli !== null) && (
        <div className="flex flex-wrap items-center justify-center gap-2 text-xs">
          {claudeCli !== null && (
            <CliStatusPill
              label="Claude Code"
              status={claudeCli}
              installCmd={CLAUDE_INSTALL_CMD}
              copied={copiedKey === "claude"}
              onCopy={() => copyCmd("claude", claudeCli.reason === "too-old" ? `${CLAUDE_INSTALL_CMD}@latest` : CLAUDE_INSTALL_CMD)}
            />
          )}

          {codexCli !== null && (
            <CliStatusPill
              label="Codex"
              status={codexCli}
              installCmd={CODEX_INSTALL_CMD}
              copied={copiedKey === "codex"}
              onCopy={() => copyCmd("codex", codexCli.reason === "too-old" ? `${CODEX_INSTALL_CMD}@latest` : CODEX_INSTALL_CMD)}
            />
          )}

          {piCli !== null && (
            <CliStatusPill
              label="Pi"
              status={piCli}
              installCmd={PI_INSTALL_CMD}
              copied={copiedKey === "pi"}
              onCopy={() => copyCmd("pi", piCli.reason === "too-old" ? `${PI_INSTALL_CMD}@latest` : PI_INSTALL_CMD)}
            />
          )}

          {agyCli !== null && (
            <span
              title={agyCli.version ? `v${agyCli.version}` : undefined}
              className="inline-flex items-center gap-1.5 rounded-full border border-edge bg-surface-subtle/60 px-2.5 py-1 text-content-subtle"
            >
              <span
                className={
                  agyCli.usable
                    ? "h-1.5 w-1.5 rounded-full bg-emerald-500"
                    : "h-1.5 w-1.5 rounded-full bg-content-subtle/50"
                }
              />
              <span className="font-medium text-content">Antigravity</span>
              <span>
                {agyCli.usable
                  ? t("chatStream.welcome.envReady")
                  : t("chatStream.welcome.envMissing")}
              </span>
            </span>
          )}
        </div>
      )}
    </div>
  );
}
