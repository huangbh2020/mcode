/**
 * Bot detail workbench dialog (desktop modal shell).
 *
 * Delegates all tab contents to the shared panels (`BotItemsPanel`,
 * `BotWorkersPanel`, `BotChannelsPanel`, `BotRoutinesPanel`, `BotSoulPanel`,
 * `BotMemoryPanel`, `BotInspectPanel`, `BotSettingsPanel`) so desktop and
 * mobile workbenches stay 100% aligned.
 */
import { useMemo } from "react";
import { Dialog } from "@renderer/components/ui/index.js";
import { cn } from "@renderer/lib/cn.js";
import {
  IconBrain,
  IconClock,
  IconEye,
  IconFileText,
  IconFolderOpen,
  IconGitFork,
  IconListCheck,
  IconPlugConnected,
  IconSettings,
} from "@renderer/lib/icons.js";
import { api } from "@renderer/lib/api.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { useBotStore } from "@renderer/stores/botStore.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { BotAvatarView } from "./BotAvatarView.js";
import { BotInspectPanel } from "./BotInspectPanel.js";
import { BotItemsPanel } from "./BotItemsPanel.js";
import { BotChannelsPanel } from "./BotChannelsPanel.js";
import { BotRoutinesPanel } from "./BotRoutinesPanel.js";
import {
  BotMemoryPanel,
  BotSettingsPanel,
  BotSoulPanel,
  BotWorkersPanel,
} from "./BotWorkbenchPanels.js";
import {
  collectBotWorkerSessions,
  getSessionPendingAttention,
} from "./botPendingAttention.js";

export function BotDetailDialog() {
  const botId = useBotStore((s) => s.activeDetailBotId);
  if (!botId) return null;
  return <BotDetailDialogContent key={botId} botId={botId} />;
}

function BotDetailDialogContent({ botId }: { botId: string }) {
  const { t } = useI18n();
  const rawTab = useBotStore((s) => s.detailTab);
  const tab = rawTab === "overview" ? "items" : rawTab;
  const setDetailTab = useBotStore((s) => s.setDetailTab);
  const closeBotDetail = useBotStore((s) => s.closeBotDetail);
  const bots = useBotStore((s) => s.bots);
  const homeFilesByBot = useBotStore((s) => s.homeFilesByBot);
  const sessionsByBot = useBotStore((s) => s.sessionsByBot);
  const needsYouCounts = useBotStore((s) => s.needsYouCounts);

  const orchWorkersById = useSessionStore((s) => s.orchWorkersById);
  const pendingApprovals = useSessionStore((s) => s.pendingApprovals);
  const pendingPlanApprovalBySession = useSessionStore((s) => s.pendingPlanApprovalBySession);
  const pendingQuestionBySession = useSessionStore((s) => s.pendingQuestionBySession);

  const bot = useMemo(() => bots.find((b) => b.id === botId) ?? null, [bots, botId]);
  const files = homeFilesByBot[botId];
  const workerSessions = useMemo(
    () => Array.from(collectBotWorkerSessions(botId, sessionsByBot, orchWorkersById).values()),
    [botId, sessionsByBot, orchWorkersById],
  );
  const workerPendingCount = useMemo(() => {
    let n = 0;
    for (const w of workerSessions) {
      const att = getSessionPendingAttention(
        w.id,
        pendingApprovals,
        pendingPlanApprovalBySession,
        pendingQuestionBySession,
      );
      if (att) n += att.count;
    }
    return n;
  }, [workerSessions, pendingApprovals, pendingPlanApprovalBySession, pendingQuestionBySession]);
  const needsYouCount = botId ? (needsYouCounts[botId] ?? 0) : 0;

  if (!bot) return null;

  return (
    <Dialog.Root
      open={!!botId}
      onOpenChange={(next) => {
        if (!next) closeBotDetail();
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop />
        <Dialog.Popup className="flex h-[700px] max-h-[88dvh] w-[920px] max-w-[96vw] flex-col p-3.5 sm:max-w-[94vw] sm:p-5">
          {/* Header */}
          <div className="flex items-center justify-between gap-3 border-b border-edge pb-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <BotAvatarView avatar={bot.avatar} name={bot.name} size={32} radius={10} />
              <div className="min-w-0">
                <Dialog.Title className="truncate text-sm font-semibold text-content">
                  {bot.name}
                </Dialog.Title>
                {files?.homeDir && (
                  <div className="flex items-center gap-1.5 text-[11px] text-content-subtle">
                    <span className="truncate font-mono">{files.homeDir}</span>
                    <button
                      type="button"
                      onClick={() => void api.shell.openPath({ path: files.homeDir })}
                      className="inline-flex shrink-0 items-center gap-0.5 text-accent hover:underline"
                      title={t("bots.openFolder")}
                    >
                      <IconFolderOpen size={12} />
                    </button>
                  </div>
                )}
              </div>
            </div>
            <Dialog.Close />
          </div>

          {/* Tabs — single-line grouped navigation (never wraps onto two rows) */}
          <div className="no-scrollbar mt-3 flex flex-nowrap items-center gap-0.5 overflow-x-auto border-b border-edge">
            {(
              [
                { id: "items", labelKey: "bots.detail.tabItems", titleKey: "bots.detail.tabItems", Icon: IconListCheck, badge: needsYouCount, sepBefore: false },
                { id: "workers", labelKey: "bots.detail.tabWorkers", titleKey: "bots.detail.tabWorkers", Icon: IconGitFork, badge: workerSessions.length, sepBefore: false },
                { id: "channels", labelKey: "bots.detail.tabChannels", titleKey: "bots.detail.tabChannels", Icon: IconPlugConnected, badge: bot.channels.length, sepBefore: true },
                { id: "routines", labelKey: "bots.overview.routinesShort", titleKey: "bots.detail.tabRoutines", Icon: IconClock, badge: 0, sepBefore: false },
                { id: "soul", labelKey: "bots.contact.soulShort", titleKey: "bots.detail.tabSoul", Icon: IconFileText, badge: 0, sepBefore: true },
                { id: "memory", labelKey: "bots.contact.memoryShort", titleKey: "bots.detail.tabMemory", Icon: IconBrain, badge: 0, sepBefore: false },
                { id: "inspect", labelKey: "bots.detail.tabInspect", titleKey: "bots.detail.tabInspectTitle", Icon: IconEye, badge: 0, sepBefore: false },
                { id: "settings", labelKey: "bots.overview.openSettings", titleKey: "bots.detail.tabSettings", Icon: IconSettings, badge: 0, sepBefore: true },
              ] as const
            ).map(({ id, labelKey, titleKey, Icon, badge, sepBefore }) => (
              <div key={id} className="flex shrink-0 items-center">
                {sepBefore && (
                  <span aria-hidden className="mx-1.5 h-3.5 w-px shrink-0 bg-edge/80" />
                )}
                <button
                  type="button"
                  title={t(titleKey)}
                  onClick={() => setDetailTab(id)}
                  className={cn(
                    "relative inline-flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-t-md px-2.5 text-xs font-medium transition-colors",
                    tab === id
                      ? "font-semibold text-accent-strong dark:text-accent"
                      : "text-content-muted hover:bg-surface-hover/70 hover:text-content",
                  )}
                >
                  <Icon size={13.5} className="shrink-0" />
                  <span>{t(labelKey)}</span>
                  {badge > 0 && (
                    <span
                      className={cn(
                        "rounded-full px-1.5 text-[10px] font-semibold leading-4 tabular-nums",
                        id === "items" || (id === "workers" && workerPendingCount > 0)
                          ? "bg-amber-500/20 text-amber-500"
                          : "bg-surface-muted text-content-subtle",
                      )}
                    >
                      {id === "workers" && workerPendingCount > 0 ? workerPendingCount : badge}
                    </span>
                  )}
                  {tab === id && (
                    <span
                      aria-hidden
                      className="pointer-events-none absolute inset-x-2 -bottom-px h-[2px] rounded-full bg-accent"
                    />
                  )}
                </button>
              </div>
            ))}
          </div>

          {/* Body */}
          <div className="mt-3 min-h-0 flex-1 overflow-y-auto">
            {tab === "items" && <BotItemsPanel botId={bot.id} />}
            {tab === "workers" && <BotWorkersPanel bot={bot} />}
            {tab === "channels" && <BotChannelsPanel bot={bot} />}
            {tab === "routines" && <BotRoutinesPanel bot={bot} />}
            {tab === "soul" && <BotSoulPanel bot={bot} />}
            {tab === "memory" && <BotMemoryPanel bot={bot} />}
            {tab === "inspect" && <BotInspectPanel botId={bot.id} />}
            {tab === "settings" && <BotSettingsPanel bot={bot} />}
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
