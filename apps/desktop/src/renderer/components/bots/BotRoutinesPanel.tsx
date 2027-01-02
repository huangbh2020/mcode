/**
 * Phase 4 UI Panel: Built-in proactive Bot loops (`look-around`, `tidy`) and
 * custom scheduled routines backed by `AutomationScheduler`.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import type { Bot, BotRoutineSummary } from "@contracts/bot";
import type { Automation, AutomationSchedule } from "@contracts/automation";
import {
  EMPTY_AUTOMATIONS,
  filterAutomationsForScope,
} from "@renderer/components/automation/automationScope.js";
import { Button, Input } from "@renderer/components/ui/index.js";
import { cn } from "@renderer/lib/cn.js";
import {
  IconClock,
  IconLoader2,
  IconPencil,
  IconPlayerPlay,
  IconPlus,
  IconSparkles,
  IconTrash,
} from "@renderer/lib/icons.js";
import { api } from "@renderer/lib/api.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { useBotStore } from "@renderer/stores/botStore.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { useToastStore } from "@renderer/stores/toastStore.js";
import { formatFullTime } from "@renderer/lib/time.js";

const WEEKDAY_LABELS_ZH = ["日", "一", "二", "三", "四", "五", "六"];
const WEEKDAY_LABELS_EN = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];

function toDatetimeLocalValue(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

function statusBadgeTone(status: BotRoutineSummary["lastStatus"]): string {
  switch (status) {
    case "running":
      return "bg-accent/15 text-accent";
    case "waiting-approval":
      return "bg-amber-500/15 text-amber-500";
    case "success":
      return "bg-emerald-500/15 text-emerald-500";
    case "failed":
      return "bg-rose-500/15 text-rose-500";
    default:
      return "";
  }
}

export function BotRoutinesPanel({
  bot,
  onAfterOpenSession,
}: {
  bot: Bot;
  onAfterOpenSession?: () => void;
}) {
  const { t, locale } = useI18n();
  const loadBots = useBotStore((s) => s.loadBots);
  const closeBotDetail = useBotStore((s) => s.closeBotDetail);
  const openTab = useSessionStore((s) => s.openTab);
  const automations = useSessionStore((s) => s.automations);
  const automationsLoaded = useSessionStore((s) => s.automationsLoaded);
  const loadAutomations = useSessionStore((s) => s.loadAutomations);

  const [routines, setRoutines] = useState<BotRoutineSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    if (!automationsLoaded) void loadAutomations();
  }, [automationsLoaded, loadAutomations]);

  const scopedAutomations = useMemo(() => {
    const filtered = filterAutomationsForScope(automations, { botId: bot.id });
    return filtered.length > 0 ? filtered : EMPTY_AUTOMATIONS;
  }, [automations, bot.id]);

  const scopedAutomationById = useMemo(() => {
    const map = new Map<string, Automation>();
    for (const a of scopedAutomations) map.set(a.id, a);
    return map;
  }, [scopedAutomations]);

  const mergedRoutines = useMemo<BotRoutineSummary[]>(() => {
    if (scopedAutomationById.size === 0) return routines;
    const seen = new Set<string>();
    const out = routines.map((r) => {
      seen.add(r.id);
      const live = scopedAutomationById.get(r.id);
      if (!live) return r;
      return {
        ...r,
        title: live.title,
        prompt: live.prompt,
        enabled: live.enabled,
        schedule: live.schedule,
        lastRunAt: live.lastRunAt,
        nextRunAt: live.nextRunAt,
        lastStatus: live.lastStatus,
        updatedAt: live.updatedAt,
      };
    });
    for (const live of scopedAutomations) {
      if (seen.has(live.id)) continue;
      out.push({
        id: live.id,
        botId: live.botId ?? bot.id,
        triggerKind: live.triggerKind ?? "schedule",
        title: live.title,
        prompt: live.prompt,
        taskSessionId: live.taskSessionId,
        schedule: live.schedule,
        enabled: live.enabled,
        lastRunAt: live.lastRunAt,
        nextRunAt: live.nextRunAt,
        lastStatus: live.lastStatus,
        keepRuns: live.keepRuns,
        updatedAt: live.updatedAt,
      });
    }
    return out;
  }, [routines, scopedAutomationById, scopedAutomations, bot.id]);

  // Built-in loop time drafts
  const [lookTime, setLookTime] = useState("09:30");
  const [tidyTime, setTidyTime] = useState("03:00");

  // Custom routine form
  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [prompt, setPrompt] = useState("");
  const [freqType, setFreqType] = useState<"daily" | "weekly" | "monthly" | "once" | "interval" | "cron">("daily");
  const [timeVal, setTimeVal] = useState("09:00");
  const [weekdays, setWeekdays] = useState<number[]>([1, 2, 3, 4, 5]);
  const [monthDay, setMonthDay] = useState(1);
  const [onceAt, setOnceAt] = useState(() => toDatetimeLocalValue(Date.now() + 3600_000));
  const [intervalMin, setIntervalMin] = useState(60);
  const [cronExpr, setCronExpr] = useState("0 9 * * 1-5");
  const [saving, setSaving] = useState(false);

  const weekdayLabels = locale === "zh" ? WEEKDAY_LABELS_ZH : WEEKDAY_LABELS_EN;

  const formatScheduleBadge = (s: AutomationSchedule): string => {
    switch (s.type) {
      case "daily":
        return t("bots.routines.badgeDaily", { time: s.time });
      case "weekly":
        return t("bots.routines.badgeWeekly", {
          days: s.weekdays.map((d) => weekdayLabels[d] ?? String(d)).join(","),
          time: s.time,
        });
      case "monthly":
        return t("bots.routines.badgeMonthly", { day: s.day, time: s.time });
      case "interval":
        return t("bots.routines.badgeInterval", { min: s.everyMinutes });
      case "cron":
        return s.expr;
      case "once":
        return formatFullTime(s.at);
    }
  };

  const renderStatusBadge = (status: BotRoutineSummary["lastStatus"]) => {
    if (!status) return null;
    const label =
      status === "running"
        ? t("bots.routines.statusRunning")
        : status === "waiting-approval"
          ? t("bots.routines.statusWaiting")
          : status === "success"
            ? t("bots.routines.statusSuccess")
            : t("bots.routines.statusFailed");
    return (
      <span className={cn("rounded px-1.5 py-0.5 text-[10px] font-medium", statusBadgeTone(status))}>
        {label}
      </span>
    );
  };

  const refresh = useCallback(async () => {
    try {
      const res = await api.bot.listRoutines({ id: bot.id });
      setRoutines(res.routines);
      const look = res.routines.find((r) => r.triggerKind === "look-around");
      if (look?.schedule.type === "daily") setLookTime(look.schedule.time);
      const tidy = res.routines.find((r) => r.triggerKind === "tidy");
      if (tidy?.schedule.type === "weekly" || tidy?.schedule.type === "daily") {
        setTidyTime(tidy.schedule.time);
      }
    } finally {
      setLoading(false);
    }
  }, [bot.id]);

  useEffect(() => {
    setLoading(true);
    void refresh();
    const unsubBot = api.on.botEvent((msg) => {
      if (msg.botId === bot.id && msg.kind === "updated") {
        void refresh();
      }
    });
    const unsubAuto = api.on.automationEvent(() => {
      void refresh();
    });
    return () => {
      unsubBot();
      unsubAuto();
    };
  }, [bot.id, refresh]);

  const lookAround = useMemo(
    () => mergedRoutines.find((r) => r.triggerKind === "look-around") ?? null,
    [mergedRoutines],
  );
  const tidyUp = useMemo(
    () => mergedRoutines.find((r) => r.triggerKind === "tidy") ?? null,
    [mergedRoutines],
  );
  const customRoutines = useMemo(
    () => mergedRoutines.filter((r) => r.triggerKind === "schedule"),
    [mergedRoutines],
  );

  const handleToggleBuiltin = async (kind: "look-around" | "tidy", enabled: boolean) => {
    setBusyId(kind);
    try {
      const schedule: AutomationSchedule =
        kind === "look-around"
          ? { type: "daily", time: lookTime || "09:30" }
          : tidyUp?.schedule.type === "weekly"
            ? { type: "weekly", weekdays: tidyUp.schedule.weekdays, time: tidyTime || "03:00" }
            : { type: "daily", time: tidyTime || "03:00" };
      await api.bot.configureBuiltinLoop({ botId: bot.id, kind, enabled, schedule });
      await Promise.all([refresh(), loadBots()]);
    } catch (err) {
      useToastStore.getState().push({
        kind: "error",
        title: t("bots.routines.failedToast", { error: (err as Error).message }),
      });
    } finally {
      setBusyId(null);
    }
  };

  const handleRunBuiltinNow = async (kind: "look-around" | "tidy") => {
    setBusyId(`run:${kind}`);
    try {
      const res = await api.bot.runBuiltinLoopNow({ botId: bot.id, kind });
      if (!res.ok) {
        useToastStore.getState().push({
          kind: "error",
          title: t("bots.routines.failedToast", { error: res.error ?? "unknown" }),
        });
        return;
      }
      useToastStore.getState().push({ kind: "info", title: t("bots.routines.startedToast") });
      await refresh();
    } finally {
      setBusyId(null);
    }
  };

  const openCreateForm = () => {
    setEditingId(null);
    setTitle("");
    setPrompt("");
    setFreqType("daily");
    setTimeVal("09:00");
    setWeekdays([1, 2, 3, 4, 5]);
    setMonthDay(1);
    setOnceAt(toDatetimeLocalValue(Date.now() + 3600_000));
    setIntervalMin(60);
    setCronExpr("0 9 * * 1-5");
    setFormOpen(true);
  };

  const openEditForm = (r: BotRoutineSummary) => {
    setEditingId(r.id);
    setTitle(r.title);
    setPrompt(r.prompt);
    setFreqType(r.schedule.type);
    if (r.schedule.type === "daily") {
      setTimeVal(r.schedule.time);
    } else if (r.schedule.type === "weekly") {
      setWeekdays(r.schedule.weekdays);
      setTimeVal(r.schedule.time);
    } else if (r.schedule.type === "monthly") {
      setMonthDay(r.schedule.day);
      setTimeVal(r.schedule.time);
    } else if (r.schedule.type === "once") {
      setOnceAt(toDatetimeLocalValue(r.schedule.at));
    } else if (r.schedule.type === "interval") {
      setIntervalMin(r.schedule.everyMinutes);
    } else if (r.schedule.type === "cron") {
      setCronExpr(r.schedule.expr);
    }
    setFormOpen(true);
  };

  const buildSchedule = (): AutomationSchedule => {
    if (freqType === "weekly") {
      return { type: "weekly", weekdays: weekdays.length > 0 ? weekdays : [1], time: timeVal || "09:00" };
    }
    if (freqType === "monthly") {
      return { type: "monthly", day: Math.min(31, Math.max(1, Math.round(monthDay) || 1)), time: timeVal || "09:00" };
    }
    if (freqType === "once") {
      const parsed = Date.parse(onceAt);
      return { type: "once", at: Number.isFinite(parsed) && parsed > 0 ? parsed : Date.now() + 3600_000 };
    }
    if (freqType === "interval") {
      return { type: "interval", everyMinutes: Math.max(5, Math.round(intervalMin) || 60) };
    }
    if (freqType === "cron") {
      return { type: "cron", expr: cronExpr.trim() || "0 9 * * 1-5" };
    }
    return { type: "daily", time: timeVal || "09:00" };
  };

  const handleSaveCustom = async () => {
    if (!title.trim() || !prompt.trim()) return;
    setSaving(true);
    try {
      await api.bot.upsertRoutine({
        botId: bot.id,
        ...(editingId ? { id: editingId } : {}),
        title: title.trim(),
        prompt: prompt.trim(),
        schedule: buildSchedule(),
        enabled: true,
      });
      setFormOpen(false);
      await refresh();
      useToastStore.getState().push({ kind: "info", title: t("bots.routines.savedToast") });
    } catch (err) {
      useToastStore.getState().push({
        kind: "error",
        title: t("bots.routines.failedToast", { error: (err as Error).message }),
      });
    } finally {
      setSaving(false);
    }
  };

  const handleToggleRoutine = async (r: BotRoutineSummary) => {
    setBusyId(r.id);
    try {
      await api.bot.toggleRoutine({ botId: bot.id, routineId: r.id, enabled: !r.enabled });
      await refresh();
    } catch (err) {
      useToastStore.getState().push({
        kind: "error",
        title: t("bots.routines.failedToast", { error: (err as Error).message }),
      });
    } finally {
      setBusyId(null);
    }
  };

  const handleRunRoutineNow = async (r: BotRoutineSummary) => {
    setBusyId(`run:${r.id}`);
    try {
      const res = await api.bot.runRoutineNow({ botId: bot.id, routineId: r.id });
      if (!res.ok) {
        useToastStore.getState().push({
          kind: "error",
          title: t("bots.routines.failedToast", { error: res.error ?? "unknown" }),
        });
        return;
      }
      useToastStore.getState().push({ kind: "info", title: t("bots.routines.startedToast") });
      await refresh();
    } finally {
      setBusyId(null);
    }
  };

  const handleDeleteRoutine = async (r: BotRoutineSummary) => {
    setBusyId(r.id);
    try {
      await api.bot.deleteRoutine({ botId: bot.id, routineId: r.id });
      await refresh();
      useToastStore.getState().push({ kind: "info", title: t("bots.routines.deletedToast") });
    } finally {
      setBusyId(null);
    }
  };

  const toggleWeekday = (day: number) => {
    setWeekdays((prev) =>
      prev.includes(day) ? prev.filter((d) => d !== day) : [...prev, day].sort((a, b) => a - b),
    );
  };

  return (
    <div className="space-y-4 pr-1">
      {bot.paused && (
        <div className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-600 dark:text-amber-400">
          {t("bots.routines.pausedNotice")}
        </div>
      )}

      {/* Built-in Proactive Loops */}
      <div className="space-y-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-content">
          <IconSparkles size={13} className="text-accent" />
          <span>{t("bots.routines.builtinTitle")}</span>
        </div>

        {(
          [
            {
              kind: "look-around" as const,
              title: t("bots.routines.lookAroundTitle"),
              desc: t("bots.routines.lookAroundDesc"),
              row: lookAround,
              timeValue: lookTime,
              setTimeValue: setLookTime,
            },
            {
              kind: "tidy" as const,
              title: t("bots.routines.tidyTitle"),
              desc: t("bots.routines.tidyDesc"),
              row: tidyUp,
              timeValue: tidyTime,
              setTimeValue: setTidyTime,
            },
          ] as const
        ).map(({ kind, title: loopTitle, desc, row, timeValue, setTimeValue }) => {
          const enabled = Boolean(row?.enabled);
          return (
            <div key={kind} className="space-y-2 rounded-lg border border-edge bg-surface p-3">
              <div className="flex flex-col gap-2.5 sm:flex-row sm:items-start sm:justify-between sm:gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-semibold text-content">{loopTitle}</span>
                    {row && (
                      <span className="rounded bg-surface-muted px-1.5 py-0.5 font-mono text-[10px] text-content-muted">
                        {formatScheduleBadge(row.schedule)}
                      </span>
                    )}
                    {row && renderStatusBadge(row.lastStatus)}
                  </div>
                  <p className="mt-1 text-[11px] leading-relaxed text-content-muted">{desc}</p>
                  <div className="mt-1.5 flex flex-wrap items-center gap-3 text-[10px] text-content-subtle">
                    <span>
                      {row?.lastRunAt
                        ? t("bots.routines.lastRun", { time: formatFullTime(row.lastRunAt) })
                        : t("bots.routines.neverRun")}
                    </span>
                    {row?.nextRunAt && enabled && (
                      <span>{t("bots.routines.nextRun", { time: formatFullTime(row.nextRunAt) })}</span>
                    )}
                  </div>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  <input
                    type="time"
                    value={timeValue}
                    onChange={(e) => setTimeValue(e.target.value)}
                    className="h-8 rounded border border-edge bg-surface px-1.5 font-mono text-xs text-content outline-none sm:h-7 sm:text-[11px]"
                  />
                  <Button
                    variant={enabled ? "secondary" : "primary"}
                    size="sm"
                    className="min-h-[32px] sm:min-h-0"
                    disabled={busyId === kind}
                    onClick={() => void handleToggleBuiltin(kind, !enabled)}
                  >
                    {enabled ? t("bots.channels.disable") : t("bots.channels.enable")}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="min-h-[32px] sm:min-h-0"
                    disabled={busyId === `run:${kind}` || bot.paused}
                    onClick={() => void handleRunBuiltinNow(kind)}
                    title={t("bots.routines.runNow")}
                  >
                    <IconPlayerPlay size={12} />
                  </Button>
                  {row?.taskSessionId && (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="min-h-[32px] sm:min-h-0"
                      onClick={() => {
                        void openTab(row.taskSessionId);
                        closeBotDetail();
                        onAfterOpenSession?.();
                      }}
                    >
                      {t("bots.routines.openSession")}
                    </Button>
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {/* Custom Scheduled Routines */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-content">
            <IconClock size={13} className="text-accent" />
            <span>{t("bots.routines.customTitle")}</span>
          </div>
          {!formOpen && (
            <Button variant="primary" size="sm" onClick={openCreateForm}>
              <IconPlus size={12} />
              {t("bots.routines.newBtn")}
            </Button>
          )}
        </div>

        {formOpen && (
          <div className="space-y-2.5 rounded-md border border-edge bg-surface-muted/30 p-3">
            <div>
              <label className="mb-1 block text-[11px] text-content-muted">
                {t("bots.routines.titleLabel")}
              </label>
              <Input
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={t("bots.routines.titlePlaceholder")}
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] text-content-muted">
                {t("bots.routines.promptLabel")}
              </label>
              <textarea
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                rows={3}
                placeholder={t("bots.routines.promptPlaceholder")}
                className="w-full rounded-md border border-edge bg-surface p-2 text-xs text-content outline-none focus:border-accent"
              />
            </div>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-[11px] text-content-muted">
                  {t("bots.routines.scheduleType")}
                </label>
                <select
                  value={freqType}
                  onChange={(e) => setFreqType(e.target.value as typeof freqType)}
                  className="h-8 w-full rounded-md border border-edge bg-surface px-2 text-xs text-content outline-none"
                >
                  <option value="daily">{t("bots.routines.freqDaily")}</option>
                  <option value="weekly">{t("bots.routines.freqWeekly")}</option>
                  <option value="monthly">{t("bots.routines.freqMonthly")}</option>
                  <option value="once">{t("bots.routines.freqOnce")}</option>
                  <option value="interval">{t("bots.routines.freqInterval")}</option>
                  <option value="cron">{t("bots.routines.freqCron")}</option>
                </select>
              </div>
              {(freqType === "daily" || freqType === "weekly" || freqType === "monthly") && (
                <div>
                  <label className="mb-1 block text-[11px] text-content-muted">
                    {t("bots.routines.timeLabel")}
                  </label>
                  <input
                    type="time"
                    value={timeVal}
                    onChange={(e) => setTimeVal(e.target.value)}
                    className="h-8 w-full rounded-md border border-edge bg-surface px-2 font-mono text-xs text-content outline-none"
                  />
                </div>
              )}
              {freqType === "monthly" && (
                <div>
                  <label className="mb-1 block text-[11px] text-content-muted">
                    {t("bots.routines.monthDayLabel")}
                  </label>
                  <Input
                    type="number"
                    min={1}
                    max={31}
                    value={String(monthDay)}
                    onChange={(e) => setMonthDay(Number(e.target.value))}
                  />
                </div>
              )}
              {freqType === "once" && (
                <div>
                  <label className="mb-1 block text-[11px] text-content-muted">
                    {t("bots.routines.onceAtLabel")}
                  </label>
                  <input
                    type="datetime-local"
                    value={onceAt}
                    onChange={(e) => setOnceAt(e.target.value)}
                    className="h-8 w-full rounded-md border border-edge bg-surface px-2 font-mono text-xs text-content outline-none"
                  />
                </div>
              )}
              {freqType === "interval" && (
                <div>
                  <label className="mb-1 block text-[11px] text-content-muted">
                    {t("bots.routines.intervalLabel")}
                  </label>
                  <Input
                    type="number"
                    min={5}
                    value={String(intervalMin)}
                    onChange={(e) => setIntervalMin(Number(e.target.value))}
                  />
                </div>
              )}
              {freqType === "cron" && (
                <div>
                  <label className="mb-1 block text-[11px] text-content-muted">
                    {t("bots.routines.cronLabel")}
                  </label>
                  <Input
                    value={cronExpr}
                    onChange={(e) => setCronExpr(e.target.value)}
                    placeholder="0 9 * * 1-5"
                  />
                </div>
              )}
            </div>
            {freqType === "weekly" && (
              <div>
                <label className="mb-1 block text-[11px] text-content-muted">
                  {t("bots.routines.weekdaysLabel")}
                </label>
                <div className="flex gap-1">
                  {weekdayLabels.map((lbl, idx) => (
                    <button
                      key={idx}
                      type="button"
                      onClick={() => toggleWeekday(idx)}
                      className={cn(
                        "h-8 flex-1 rounded border text-[11px] font-medium transition-colors sm:h-7 sm:w-8 sm:flex-none",
                        weekdays.includes(idx)
                          ? "border-accent bg-accent/15 text-accent"
                          : "border-edge bg-surface text-content-muted",
                      )}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
              </div>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" size="sm" onClick={() => setFormOpen(false)}>
                {t("bots.channels.cancel")}
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={saving || !title.trim() || !prompt.trim()}
                onClick={() => void handleSaveCustom()}
              >
                {saving && <IconLoader2 size={12} className="animate-spin" />}
                {t("bots.routines.save")}
              </Button>
            </div>
          </div>
        )}

        {loading ? (
          <div className="flex h-16 items-center justify-center text-xs text-content-subtle">
            <IconLoader2 size={14} className="animate-spin" />
          </div>
        ) : customRoutines.length === 0 ? (
          <div className="flex h-20 items-center justify-center rounded-md border border-dashed border-edge p-4 text-center text-xs text-content-subtle">
            {t("bots.routines.empty")}
          </div>
        ) : (
          <div className="space-y-2">
            {customRoutines.map((r) => (
              <div key={r.id} className="rounded-lg border border-edge bg-surface p-3">
                <div className="flex flex-col gap-2.5 sm:flex-row sm:items-start sm:justify-between sm:gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="min-w-0 break-words text-xs font-semibold text-content">{r.title}</span>
                      <span className="rounded bg-surface-muted px-1.5 py-0.5 font-mono text-[10px] text-content-muted">
                        {formatScheduleBadge(r.schedule)}
                      </span>
                      {renderStatusBadge(r.lastStatus)}
                      {!r.enabled && (
                        <span className="rounded bg-surface-muted px-1.5 py-0.5 text-[10px] text-content-subtle">
                          {t("bots.channels.disable")}
                        </span>
                      )}
                    </div>
                    <p className="mt-1 line-clamp-2 text-[11px] text-content-muted">{r.prompt}</p>
                    <div className="mt-1 flex flex-wrap gap-3 text-[10px] text-content-subtle">
                      <span>
                        {r.lastRunAt
                          ? t("bots.routines.lastRun", { time: formatFullTime(r.lastRunAt) })
                          : t("bots.routines.neverRun")}
                      </span>
                      {r.nextRunAt && r.enabled && (
                        <span>{t("bots.routines.nextRun", { time: formatFullTime(r.nextRunAt) })}</span>
                      )}
                    </div>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-1">
                    <Button
                      variant="ghost"
                      size="sm"
                      className="min-h-[32px] sm:min-h-0"
                      disabled={busyId === `run:${r.id}` || bot.paused}
                      onClick={() => void handleRunRoutineNow(r)}
                      title={t("bots.routines.runNow")}
                    >
                      <IconPlayerPlay size={12} />
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="min-h-[32px] sm:min-h-0"
                      disabled={busyId === r.id}
                      onClick={() => openEditForm(r)}
                      title={t("bots.routines.editTitle")}
                    >
                      <IconPencil size={12} />
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="min-h-[32px] sm:min-h-0"
                      disabled={busyId === r.id}
                      onClick={() => void handleToggleRoutine(r)}
                    >
                      {r.enabled ? t("bots.channels.disable") : t("bots.channels.enable")}
                    </Button>
                    {r.taskSessionId && (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="min-h-[32px] sm:min-h-0"
                        onClick={() => {
                          void openTab(r.taskSessionId);
                          closeBotDetail();
                          onAfterOpenSession?.();
                        }}
                      >
                        {t("bots.routines.openSession")}
                      </Button>
                    )}
                    <Button
                      variant="danger"
                      size="sm"
                      className="min-h-[32px] sm:min-h-0"
                      disabled={busyId === r.id}
                      onClick={() => void handleDeleteRoutine(r)}
                    >
                      <IconTrash size={12} />
                    </Button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
