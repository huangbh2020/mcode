/**
 * Empty-thread welcome — shown in the upper stage above the bottom-docked
 * composer on a fresh thread.
 *
 * Mirrors the exact layout of a real 1-turn conversation in `ChatPane`:
 *  - Right-aligned `.user-bubble-fill` user prompt with typing animation.
 *  - Full-width left-aligned assistant turn with a `TurnStatRow`-style header,
 *    concise feature explanation, compact tool row, and inline actions to
 *    shuffle to another random feature or fill the prompt into the composer.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { useI18n } from "@renderer/lib/i18n/index.js";
import type { MessageId } from "@renderer/lib/i18n/core.js";

export interface EmptyThreadWelcomeProps {
  /** Kept for caller compatibility; project context is shown in the composer. */
  projectName?: string;
  /** Active session ID; changing it re-rolls a random feature Q&A demo. */
  sessionId?: string;
  /** Optional callback to populate the bottom composer with the demo prompt. */
  onFillPrompt?: (prompt: string) => void;
}

interface UserPartSpec {
  kind: "text" | "chip";
  key: MessageId;
}

interface QaScenarioSpec {
  id: string;
  nameKey: MessageId;
  userParts: UserPartSpec[];
  leadKey: MessageId;
  stepKeys: [MessageId, MessageId];
  toolKey: MessageId;
  statusKey: MessageId;
  fillKey: MessageId;
}

const QA_SCENARIOS: QaScenarioSpec[] = [
  {
    id: "at-mention",
    nameKey: "chatStream.welcome.qa.atMention.name",
    userParts: [
      { kind: "text", key: "chatStream.welcome.qa.atMention.u1" },
      { kind: "chip", key: "chatStream.welcome.qa.atMention.u2" },
      { kind: "text", key: "chatStream.welcome.qa.atMention.u3" },
    ],
    leadKey: "chatStream.welcome.qa.atMention.lead",
    stepKeys: [
      "chatStream.welcome.qa.atMention.s1",
      "chatStream.welcome.qa.atMention.s2",
    ],
    toolKey: "chatStream.welcome.qa.atMention.tool",
    statusKey: "chatStream.welcome.qa.atMention.status",
    fillKey: "chatStream.welcome.qa.atMention.fill",
  },
  {
    id: "orch",
    nameKey: "chatStream.welcome.qa.orch.name",
    userParts: [
      { kind: "chip", key: "chatStream.welcome.qa.orch.u1" },
      { kind: "text", key: "chatStream.welcome.qa.orch.u2" },
    ],
    leadKey: "chatStream.welcome.qa.orch.lead",
    stepKeys: [
      "chatStream.welcome.qa.orch.s1",
      "chatStream.welcome.qa.orch.s2",
    ],
    toolKey: "chatStream.welcome.qa.orch.tool",
    statusKey: "chatStream.welcome.qa.orch.status",
    fillKey: "chatStream.welcome.qa.orch.fill",
  },
  {
    id: "sidechat",
    nameKey: "chatStream.welcome.qa.sidechat.name",
    userParts: [{ kind: "text", key: "chatStream.welcome.qa.sidechat.u1" }],
    leadKey: "chatStream.welcome.qa.sidechat.lead",
    stepKeys: [
      "chatStream.welcome.qa.sidechat.s1",
      "chatStream.welcome.qa.sidechat.s2",
    ],
    toolKey: "chatStream.welcome.qa.sidechat.tool",
    statusKey: "chatStream.welcome.qa.sidechat.status",
    fillKey: "chatStream.welcome.qa.sidechat.fill",
  },
  {
    id: "browser",
    nameKey: "chatStream.welcome.qa.browser.name",
    userParts: [
      { kind: "chip", key: "chatStream.welcome.qa.browser.u1" },
      { kind: "text", key: "chatStream.welcome.qa.browser.u2" },
    ],
    leadKey: "chatStream.welcome.qa.browser.lead",
    stepKeys: [
      "chatStream.welcome.qa.browser.s1",
      "chatStream.welcome.qa.browser.s2",
    ],
    toolKey: "chatStream.welcome.qa.browser.tool",
    statusKey: "chatStream.welcome.qa.browser.status",
    fillKey: "chatStream.welcome.qa.browser.fill",
  },
  {
    id: "plan",
    nameKey: "chatStream.welcome.qa.plan.name",
    userParts: [{ kind: "text", key: "chatStream.welcome.qa.plan.u1" }],
    leadKey: "chatStream.welcome.qa.plan.lead",
    stepKeys: [
      "chatStream.welcome.qa.plan.s1",
      "chatStream.welcome.qa.plan.s2",
    ],
    toolKey: "chatStream.welcome.qa.plan.tool",
    statusKey: "chatStream.welcome.qa.plan.status",
    fillKey: "chatStream.welcome.qa.plan.fill",
  },
  {
    id: "worktree",
    nameKey: "chatStream.welcome.qa.worktree.name",
    userParts: [{ kind: "text", key: "chatStream.welcome.qa.worktree.u1" }],
    leadKey: "chatStream.welcome.qa.worktree.lead",
    stepKeys: [
      "chatStream.welcome.qa.worktree.s1",
      "chatStream.welcome.qa.worktree.s2",
    ],
    toolKey: "chatStream.welcome.qa.worktree.tool",
    statusKey: "chatStream.welcome.qa.worktree.status",
    fillKey: "chatStream.welcome.qa.worktree.fill",
  },
  {
    id: "schedule",
    nameKey: "chatStream.welcome.qa.schedule.name",
    userParts: [
      { kind: "chip", key: "chatStream.welcome.qa.schedule.u1" },
      { kind: "text", key: "chatStream.welcome.qa.schedule.u2" },
    ],
    leadKey: "chatStream.welcome.qa.schedule.lead",
    stepKeys: [
      "chatStream.welcome.qa.schedule.s1",
      "chatStream.welcome.qa.schedule.s2",
    ],
    toolKey: "chatStream.welcome.qa.schedule.tool",
    statusKey: "chatStream.welcome.qa.schedule.status",
    fillKey: "chatStream.welcome.qa.schedule.fill",
  },
  {
    id: "activity",
    nameKey: "chatStream.welcome.qa.activity.name",
    userParts: [{ kind: "text", key: "chatStream.welcome.qa.activity.u1" }],
    leadKey: "chatStream.welcome.qa.activity.lead",
    stepKeys: [
      "chatStream.welcome.qa.activity.s1",
      "chatStream.welcome.qa.activity.s2",
    ],
    toolKey: "chatStream.welcome.qa.activity.tool",
    statusKey: "chatStream.welcome.qa.activity.status",
    fillKey: "chatStream.welcome.qa.activity.fill",
  },
];

function pickRandomIndex(exclude?: number): number {
  if (QA_SCENARIOS.length <= 1) return 0;
  let next = Math.floor(Math.random() * QA_SCENARIOS.length);
  if (exclude !== undefined && next === exclude) {
    next = (next + 1 + Math.floor(Math.random() * (QA_SCENARIOS.length - 1))) % QA_SCENARIOS.length;
  }
  return next;
}

export function EmptyThreadWelcome({
  projectName,
  sessionId,
  onFillPrompt,
}: EmptyThreadWelcomeProps) {
  const { t } = useI18n();
  const [scenarioIdx, setScenarioIdx] = useState<number>(() => pickRandomIndex());
  const [typedChars, setTypedChars] = useState<number>(0);
  const [showAssistant, setShowAssistant] = useState<boolean>(false);

  // Re-roll a fresh random feature tour whenever a new session is opened.
  useEffect(() => {
    setScenarioIdx((prev) => pickRandomIndex(prev));
  }, [sessionId]);

  const scenario = QA_SCENARIOS[scenarioIdx] ?? QA_SCENARIOS[0];

  const resolvedUserParts = useMemo(
    () =>
      scenario.userParts.map((part) => ({
        kind: part.kind,
        text: t(part.key),
      })),
    [scenario, t],
  );

  const totalUserChars = useMemo(
    () => resolvedUserParts.reduce((sum, p) => sum + p.text.length, 0),
    [resolvedUserParts],
  );

  // Simulated User typing -> Assistant reveal animation.
  useEffect(() => {
    setTypedChars(0);
    setShowAssistant(false);
    let current = 0;
    let revealTimer: ReturnType<typeof setTimeout> | null = null;
    const typeTimer = setInterval(() => {
      current += 2;
      if (current >= totalUserChars) {
        clearInterval(typeTimer);
        setTypedChars(totalUserChars);
        revealTimer = setTimeout(() => {
          setShowAssistant(true);
        }, 150);
      } else {
        setTypedChars(current);
      }
    }, 18);
    return () => {
      clearInterval(typeTimer);
      if (revealTimer) clearTimeout(revealTimer);
    };
  }, [scenarioIdx, totalUserChars]);

  const handleShuffle = useCallback(() => {
    setScenarioIdx((prev) => pickRandomIndex(prev));
  }, []);

  // Slice resolved user parts up to `typedChars` for the typing animation.
  let remaining = typedChars;
  const visibleParts = resolvedUserParts
    .map((part, idx) => {
      if (remaining <= 0) return null;
      const slice = part.text.slice(0, remaining);
      remaining -= slice.length;
      return { key: `${scenario.id}-${idx}`, kind: part.kind, text: slice };
    })
    .filter((p): p is { key: string; kind: "text" | "chip"; text: string } => p !== null);

  const isTyping = typedChars < totalUserChars;

  return (
    <div
      aria-label={t("chatStream.welcome.qa.badge")}
      className="mx-auto flex w-full max-w-5xl flex-col"
    >
      {/* Top project greeting divider */}
      <div className="mb-4 flex items-center gap-3 text-[11.5px] text-content-subtle">
        <span className="h-px flex-1 border-t border-dashed border-edge" />
        <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-dashed border-edge-strong/70 bg-surface-subtle/50 px-3 py-0.5 font-medium text-content-muted">
          <span className="text-accent">✦</span>
          <span>
            {projectName
              ? t("chatStream.welcome.withProject", { name: projectName })
              : t("chatStream.welcome.title")}
          </span>
        </span>
        <span className="h-px flex-1 border-t border-dashed border-edge" />
      </div>

      {/* User message row — identical geometry to a real user bubble, with dashed preview border */}
      <div className="flex justify-end">
        <div className="max-w-[85%] min-w-0">
          <div className="user-bubble-fill overflow-hidden rounded-[13px_13px_5px_13px] border border-dashed border-accent/35 px-3 py-2 text-content opacity-90 [font-size:var(--chat-font-size)]">
            {visibleParts.map((part) =>
              part.kind === "chip" ? (
                <span
                  key={part.key}
                  className="mx-0.5 inline-flex items-center rounded border border-accent/25 bg-accent/10 px-1.5 py-0.5 font-mono text-[12px] font-medium text-accent"
                >
                  {part.text}
                </span>
              ) : (
                <span key={part.key}>{part.text}</span>
              ),
            )}
            {isTyping && (
              <span className="ml-0.5 inline-block h-3.5 w-0.5 animate-pulse bg-accent align-middle" />
            )}
          </div>
        </div>
      </div>

      {/* Assistant message row — full-width left-aligned with dashed preview rail */}
      <div
        className={`mt-[var(--chat-row-gap-assistant)] w-full min-w-0 border-l-2 border-dashed border-edge-strong/80 pl-3.5 opacity-90 transition-all duration-200 ${
          showAssistant ? "translate-y-0 opacity-90" : "pointer-events-none translate-y-1 opacity-0"
        }`}
      >
        <div className="-ml-[7px] mb-1 flex min-w-0 flex-wrap items-center gap-1.5 rounded-lg px-[7px] py-1 text-content-subtle [font-size:var(--chat-fs-xs)]">
          <span className="inline-flex items-center gap-1.5 font-medium text-content">
            <span className="inline-flex h-3.5 w-3.5 items-center justify-center rounded border border-accent/25 bg-accent/10 text-[9px] font-bold text-accent">
              M
            </span>
            <span>{t("chatStream.welcome.qa.brand")}</span>
          </span>
          <span className="opacity-55">·</span>
          <span className="truncate">{t(scenario.nameKey)}</span>
          <span className="opacity-55">·</span>
          <span className="tabular-nums">0.4s</span>
          <span className="rounded-full bg-surface-subtle px-1.5 py-0.5 text-[10.5px] text-content-subtle">
            {t("chatStream.welcome.qa.demoTag")}
          </span>
        </div>

        <div className="text-content [font-size:var(--chat-font-size)] leading-relaxed">
          <p className="mb-2">{t(scenario.leadKey)}</p>
          <ul className="mb-2.5 list-disc space-y-1 pl-5 text-[13px] text-content-muted">
            {scenario.stepKeys.map((stepKey) => (
              <li key={stepKey}>{t(stepKey)}</li>
            ))}
          </ul>
          <div className="inline-flex max-w-full items-center gap-2 rounded-lg border border-edge bg-surface-subtle/60 px-2.5 py-1 text-xs text-content-subtle">
            <span className="truncate font-mono text-[11.5px] text-content">
              {t(scenario.toolKey)}
            </span>
            <span className="shrink-0 text-[11px] font-medium text-emerald-500">
              {t(scenario.statusKey)}
            </span>
          </div>
        </div>

        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            {onFillPrompt && (
              <button
                type="button"
                onClick={() => onFillPrompt(t(scenario.fillKey))}
                className="inline-flex items-center gap-1 rounded-md border border-accent/25 bg-accent/10 px-2 py-1 text-[11.5px] font-medium text-accent transition-colors hover:bg-accent hover:text-white"
              >
                <span>{t("chatStream.welcome.qa.tryBtn")}</span>
                <span>→</span>
              </button>
            )}
            <button
              type="button"
              onClick={handleShuffle}
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11.5px] text-content-subtle transition-colors hover:bg-surface-hover hover:text-content"
            >
              <span>↻</span>
              <span>{t("chatStream.welcome.qa.shuffle")}</span>
            </button>
          </div>
          <span className="text-[11px] text-content-subtle/75">
            {t("chatStream.welcome.qa.hint")}
          </span>
        </div>
      </div>
    </div>
  );
}
