/**
 * ActivitySheet — mobile bottom sheet for the chat activity console.
 *
 * On desktop the rail's console is a 380px panel anchored beside the node; on a
 * ~375px phone viewport that overflows (and the rail itself gets cramped), so
 * the phone shell opens this bottom sheet instead: full width, capped at 85dvh.
 *
 * The sheet owns only its chrome — scrim, grabber, frame — and renders the SAME
 * `ActivityConsole` the desktop panel uses, with `nodeTabs` turned on because
 * the rail is not on screen here: the node strip is how the phone moves between
 * tasks / subagents / plans / bookmarks. The console's body is the single scroll
 * area, so there are no nested scrollers on touch.
 *
 * Rendered through a portal to document.body — the in-tree anchor spot lives
 * inside `[data-chat-root]`, whose `container-type: inline-size` establishes
 * layout containment and would otherwise become the containing block for
 * fixed-position descendants (the sheet would stop short of the top bar and
 * bottom nav).
 */
import { useEffect } from "react";
import { createPortal } from "react-dom";
import type { SubagentSnapshot, BashTaskSnapshot, ServiceSnapshot } from "@contracts/runtime";
import type { Session, SessionBookmark } from "@contracts/session";
import type { TodoItem } from "@renderer/stores/sessionStore.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { useMobileBackHandler } from "@renderer/hooks/useMobileBackStack.js";
import { ActivityConsole } from "@renderer/components/chat/ActivityConsole.js";
import type { ActivityNodeKey, ActivityTabs, PlanBlock } from "@renderer/components/chat/activityShared.js";

export function ActivitySheet({
  node,
  onPickNode,
  subagents,
  todos,
  planBlocks,
  bookmarks,
  bashTasks,
  isBookmarkStale,
  tabs,
  onTabChange,
  onClose,
  onPickPlan,
  onPickBookmark,
  onRemoveBookmark,
  onStopBashTask,
  onClearSettledCommands,
  onClearSettledSubagents,
  services,
  onStopService,
  sideChats,
  sideChatRunningIds,
}: {
  node: ActivityNodeKey;
  /** Switch kind — the node strip inside the console calls this. */
  onPickNode: (node: ActivityNodeKey) => void;
  subagents: SubagentSnapshot[];
  todos: TodoItem[];
  planBlocks: PlanBlock[];
  bookmarks?: SessionBookmark[];
  bashTasks?: BashTaskSnapshot[];
  onStopBashTask?: (task: BashTaskSnapshot) => void;
  onClearSettledCommands?: () => void;
  onClearSettledSubagents?: () => void;
  services?: ServiceSnapshot[];
  onStopService?: (service: ServiceSnapshot) => void;
  sideChats?: Session[];
  sideChatRunningIds?: ReadonlySet<string>;
  isBookmarkStale?: (b: SessionBookmark) => boolean;
  tabs: ActivityTabs;
  onTabChange: (node: ActivityNodeKey, tab: string) => void;
  onClose: () => void;
  onPickPlan: (plan: string) => void;
  onPickBookmark?: (b: SessionBookmark) => void;
  onRemoveBookmark?: (b: SessionBookmark) => void;
}) {
  const { t } = useI18n();
  useMobileBackHandler(true, onClose);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return createPortal(
    <div className="fixed inset-0 z-50">
      {/* Backdrop — tap to dismiss. */}
      <button
        type="button"
        aria-label={t("chatStream.activity.close")}
        className="absolute inset-0 bg-black/45"
        onClick={onClose}
      />
      <div className="absolute inset-x-0 bottom-0 flex max-h-[85dvh] flex-col rounded-t-3xl border-t border-edge bg-surface-muted text-content shadow-2xl">
        <div className="flex shrink-0 justify-center pb-1 pt-2">
          <button
            type="button"
            onClick={onClose}
            aria-label={t("chatStream.activity.close")}
            className="grid h-5 w-full place-items-center"
          >
            <span className="h-1 w-9 rounded-full bg-content-subtle/35" />
          </button>
        </div>
        <div className="pb-safe-2 flex min-h-0 flex-1 flex-col">
          <ActivityConsole
            node={node}
            nodeTabs
            onPickNode={onPickNode}
            subagents={subagents}
            todos={todos}
            planBlocks={planBlocks}
            bookmarks={bookmarks ?? []}
            bashTasks={bashTasks}
            onStopBashTask={onStopBashTask}
            onClearSettledCommands={onClearSettledCommands}
            onClearSettledSubagents={onClearSettledSubagents}
            services={services}
            onStopService={onStopService}
            sideChats={sideChats}
            sideChatRunningIds={sideChatRunningIds}
            isBookmarkStale={isBookmarkStale}
            tabs={tabs}
            onTabChange={onTabChange}
            onClose={onClose}
            onPickPlan={onPickPlan}
            onPickBookmark={
              onPickBookmark
                ? (b) => {
                    onPickBookmark(b);
                    onClose();
                  }
                : undefined
            }
            onRemoveBookmark={onRemoveBookmark}
          />
        </div>
      </div>
    </div>,
    document.body,
  );
}
