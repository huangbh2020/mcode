import { useState, useRef, useEffect, useLayoutEffect, useMemo, memo, useCallback, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { cn } from "@renderer/lib/cn.js";
import { Menu } from "@base-ui/react/menu";
import {
  IconPlayerStop,
  IconSend2,
  IconChevronDown,
  IconChevronUp,
  IconArrowDown,
  IconArrowUp,
  IconAlertTriangle,
  IconSettings,
  IconArrowRight,
  IconCopy,
  IconCheck,
  IconLoader2,
  IconPaperclip,
  IconFile,
  IconPhoto,
  IconArrowsMaximize,
  IconClipboard,
  IconX,
  IconPencil,
  IconBolt,
  IconChevronRight,
  IconGripVertical,
  IconExternalLink,
  IconSparkles,
  IconArrowBackUp,
  IconGitFork,
  IconMessages,
  IconShieldLock,
} from "@renderer/lib/icons.js";
import { ConfirmDialog } from "@renderer/components/ui/confirm-dialog.js";
import { useCursorAnchor } from "@renderer/hooks/useCursorAnchor.js";
import { isElectron } from "@renderer/lib/platform.js";
import { useSessionStore, resolveTurnModel, isSessionChatOnScreen, EMPTY_MESSAGES, EMPTY_TODOS, EMPTY_SUBAGENTS, EMPTY_CHAT_QUEUE, EMPTY_SESSION_REF_QUEUE, EMPTY_ELEMENT_QUEUE, EMPTY_ANNOTATION_QUEUE, EMPTY_ELEMENT_ANNOTATION_QUEUE, EMPTY_PROMPT_QUEUE, EMPTY_BOOKMARKS, EMPTY_USAGE, EMPTY_BASH_TASKS, EMPTY_SERVICES, type Block, type ChatMessage, type TodoItem, type TurnMeta, type QueuedPrompt, type PromptAttachment, type StreamRateSnapshot } from "@renderer/stores/sessionStore.js";
import { useToastStore } from "@renderer/stores/toastStore.js";
import { api, isWebTransport } from "@renderer/lib/api.js";
import { pickBrowserFiles, uploadMobileFile } from "@renderer/lib/webApi.js";
import { MOBILE_UPLOAD_MAX_BYTES } from "@contracts/mobile";
import { findNormalizedTextRange, highlightRange } from "@renderer/lib/textFind.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { useNow } from "@renderer/hooks/useNow.js";
import { useComposerRowFit } from "@renderer/hooks/useComposerRowFit.js";
import type { ApprovalRequestEvent, SubagentSnapshot } from "@contracts/runtime";
import { CLAUDE_CLI_CONFIG_ID, CLAUDE_CLI_DEFAULT_MODEL } from "@contracts/customModel";
import type { Session, SessionBookmark } from "@contracts/session";
import {
  buildPluginAuthorPrompt,
  type FileSearchEntry,
  type PluginMentionCandidate,
  type PluginMentionDescriptor,
} from "@contracts/ipc";
import { prepareImageForSend } from "@renderer/lib/imageResize.js";
import type { PromptImage } from "@renderer/stores/sessionStore.js";
import {
  type ContentTag,
  appendUniqueFileTags,
  appendUniqueSessionTags,
  composePromptWithTags,
  isImageFilePath,
  makeContentTag,
  makeFileTag,
  makeElementTag,
  makeElementAnnotationsTag,
  makeAnnotationTag,
  makePluginMentionTag,
  makeWebhookNotifyTag,
  makeProjectTag,
  makeBotTag,
  shouldPromoteToTag,
  FILE_DRAG_MIME,
} from "@renderer/lib/contentTag.js";
import type { SkillInfo, BuiltInCommand } from "@renderer/lib/slashCommands.js";
import { MessageBlocks, TurnPanel, BatchToolGroup, Chevron, ProcessViewport, ProcessHeightToggle, isFoldableBlock, fileEditRowInfo, fileReadRowInfo, fileCommandRowInfo, genericToolRowInfo, EditRunRow, ReadRunRow, BashRunRow, ToolRunRow, TURN_FOLD_MS, type ProceduralBlock, type BeforeContentMap, type ToolUseBlock, type FileEditOpKind } from "./MessageBlocks.js";
import { TurnFileOwnerContext } from "./TurnFilesCard.js";
import { flattenFileCitations } from "@renderer/lib/fileCitation.js";
import { MediaLightbox, MediaThumbImage, type MediaBlock, type MediaItem } from "./mediaGallery.js";
import { CurrentOpTicker } from "./CurrentOpTicker.js";
import { ModelBadge } from "./ModelAvatar.js";
import { modelDisplayName } from "@renderer/lib/modelAvatar.js";
import { fmtTokens } from "@renderer/lib/contextWindow.js";
import {
  turnUsageDetail,
  CUMULATIVE_USAGE_PROVIDER_IDS,
  type TurnUsageDetail,
} from "@renderer/lib/turnTokens.js";
import type { TurnUsageRecord } from "@contracts/runtime";
import { RenderErrorBoundary } from "./RenderErrorBoundary.js";
import { ComposerToolbar } from "./ComposerToolbar.js";
import { AttachMenuButton } from "./AttachMenuButton.js";
import { WorktreeModeChip } from "./WorktreeModeChip.js";
import { SessionDirectoryChip } from "./SessionDirectoryChip.js";
import { ComposerToolbarToggle } from "./ComposerToolbarToggle.js";
import { AntigravityUsageBar } from "./AntigravityUsageBar.js";
import { ProviderDropdown } from "./ProviderDropdown.js";
import { WebhookPushButton } from "./WebhookPushButton.js";
import { QuestionPrompt } from "./QuestionPrompt.js";
import { ApprovalPrompt } from "./ApprovalPrompt.js";
import { PlanApprovalPrompt } from "./PlanApprovalPrompt.js";
import { ComposerEditor, type ComposerEditorHandle, type FilePillEntry } from "./ComposerEditor.js";
import { ContentTagChip } from "./ContentTagChip.js";
import { TagPopover } from "./TagPopover.js";
import { FileMentionPicker, type FileMentionPickerMode } from "./FileMentionPicker.js";
import { SessionReferencePicker } from "./SessionReferencePicker.js";
import { EmptyThreadWelcome } from "./EmptyThreadWelcome.js";
import { BotContactHeader, BotContactWelcome, BotWorkerHeader } from "@renderer/components/bots/BotContactHeader.js";
import { BotNeedsYouBanner } from "@renderer/components/bots/BotNeedsYouBanner.js";
import { useActiveFilesWorkspace } from "@renderer/lib/activeFilesWorkspace.js";
import { BotAvatarView } from "@renderer/components/bots/BotAvatarView.js";
import { BotWorkerCard } from "@renderer/components/bots/BotWorkerCard.js";
import { BotDelegationCard } from "@renderer/components/bots/BotDelegationCard.js";
import { TurnReplyQuoteBar } from "@renderer/components/bots/TurnReplyQuoteBar.js";
import {
  buildBotTaskGraph,
  EMPTY_BOT_TASK_GRAPH,
  type BotTaskThread,
} from "@renderer/components/bots/botTaskThreadModel.js";
import {
  EMPTY_BOT_PENDING_PROMPTS,
  getWorkerPendingPromptsForBot,
  hasAnyPendingAttention,
  type PendingPlanMap,
  type PendingQuestionMap,
} from "@renderer/components/bots/botPendingAttention.js";
import type { TurnReplyQuote } from "@contracts/runtime";
import type { Bot } from "@contracts/bot";
import type { Project } from "@contracts/session";
import { useBotStore } from "@renderer/stores/botStore.js";
import { SlashCommandPicker } from "./SlashCommandPicker.js";
import { ActivityCluster, ComposerSpeedBadge, type ActivityClusterHandle } from "./ActivityCluster.js";
import { BackgroundTasksBar } from "./BackgroundTasksBar.js";
import { QuickReplyBar } from "./QuickReplyBar.js";
import { resolveQuickReplyDisplayMode, splitCursorPlaceholder } from "@renderer/lib/quickReplies.js";
import type { QuickReplyItem, WebhookChannel } from "@contracts/ipc";
import { StreamAnchorPauseContext } from "./streamAnchorPause.js";
import type { Automation } from "@contracts/automation";
import {
  EMPTY_AUTOMATIONS,
  filterAutomationsForScope,
} from "@renderer/components/automation/automationScope.js";
import { isInFlightAutomation } from "@renderer/components/automation/automationFormat.js";
import { MessageTimeline, type UserItemIndexMap } from "./MessageTimeline.js";
import { SelectionToolbar, type SelectionToolbarState } from "./SelectionToolbar.js";
import { BookmarkFly } from "./BookmarkFly.js";
import { ForkSessionDialog } from "./ForkSessionDialog.js";
import { LegendList, type LegendListRef } from "@legendapp/list/react";

/**
 * Center pane: message stream + input box for a SINGLE session.
 *
 * The component receives its target sessionId as a prop so the same
 * instance type can be reused under different render strategies
 * (currently the active session only, but the signature is ready for
 * multiple simultaneous mounts if we ever want to keep hidden tabs
 * alive). All per-session state is read by keying into the store's
 * per-session buckets with this prop — no `activeSessionId` lookups
 * inside the component, so the running turn / composer / scroll
 * position are all 100% bound to this sessionId.
 */

/** 第一条消息与顶部(标签条 / 标题栏)之间的留白。作为滚动内容的顶部
 *  padding,停在顶部时可见,向下滚动后随内容滚走。48px 与历史加载骨架的
 *  pt-12 对齐——骨架消失、真消息落地时顶部位置不跳变。 */
const MESSAGE_LIST_TOP_PADDING = 48;

/** Stable style objects & key extractor for LegendList so ChatPane renders
 *  never bust the virtualizer's prop-equality checks. */
const LIST_CONTENT_CONTAINER_STYLE = { paddingTop: MESSAGE_LIST_TOP_PADDING };
const LIST_STYLE = { height: "100%", width: "100%", overscrollBehavior: "contain" as const };
const HAS_TRIGGER_CHAR_RE = /[@＠/／]/;
const COMPOSER_DRAFT_DEBOUNCE_MS = 350;

function extractChatListKey(item: RenderItem): string {
  if (item.kind === "single") return item.liveKey ?? item.msg.id;
  if (item.kind === "pendingTurn") return "pending-turn";
  if (item.kind === "liveSpineStart") return "live-spine-start";
  if (item.kind === "liveSpineEnd") return "live-spine-end";
  if (item.kind === "opsGroup") return item.liveKey ?? `ops:${item.anchorId}`;
  if (item.kind === "editRun") return item.liveKey ?? `edit:${item.anchorId}`;
  if (item.kind === "readRun") return item.liveKey ?? `read:${item.anchorId}`;
  if (item.kind === "bashRun") return item.liveKey ?? `bash:${item.anchorId}`;
  if (item.kind === "toolRun") return item.liveKey ?? `tool:${item.anchorId}`;
  const headBlock = item.panelBlocks[0];
  const disambig =
    item.textMsgs[0]?.id ??
    (headBlock?.kind === "tool_use" ? headBlock.toolCallId : "");
  return `turn:${item.turnMeta?.startedAt ?? ""}:${disambig}`;
}

/** Stable maintainScrollAtEnd configs for LegendList so identity doesn't
 *  churn across renders while bottom-anchoring is suspended. */
const MAINTAIN_SCROLL_LAYOUT_SUSPENDED = { on: { dataChange: true } } as const;
const MAINTAIN_SCROLL_FULLY_SUSPENDED = { on: {} } as const;

/** Stable empty roster for the side-chats selector (per the store rule:
 * selectors must return stable references or subscriptions loop). */
const EMPTY_SIDE_SESSIONS: Session[] = [];

/** Picker trigger chars → picker kind. CJK soft keyboards often emit
 *  full-width variants (／ U+FF0F, ＠ U+FF20) for the slash/at keys, so
 *  both forms trigger; the full-width char itself lands inside the replaced
 *  token range and is swallowed by the inserted pill. */
const TRIGGER_CHARS: Record<string, "mention" | "slash"> = {
  "@": "mention",
  "＠": "mention",
  "/": "slash",
  "／": "slash",
};

/** Uint8Array → base64. Chunked so large pasted files don't blow the call
 *  stack (String.fromCharCode spread is limited to ~32K args per call). */
function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

/** A staged (not-yet-sent) user image in the composer. Held as a full data
 *  URL so the thumbnail chip renders without an extra read; normalized to a
 *  sendable PromptImage by prepareImageForSend at send time. */
interface PendingImage {
  id: string;
  name: string;
  dataUrl: string;
}

/** Ceiling for staged images (matches the SendTurn contract's max 20). */
const MAX_PENDING_IMAGES = 20;

const EMPTY_LIVE_BEFORE: Record<string, string> = {};
const EMPTY_BOT_SESSIONS_BY_BOT: Record<string, Session[]> = {};
const EMPTY_ORCH_WORKERS: Record<string, Session> = {};
const EMPTY_PENDING_APPROVALS: ApprovalRequestEvent[] = [];
const EMPTY_PENDING_PLANS: PendingPlanMap = {};
const EMPTY_PENDING_QUESTIONS: PendingQuestionMap = {};

/** Stable empty reference for the timeline's bookmark items (memo stability —
 *  never return a fresh [] from the derivation when there's nothing to show). */
const EMPTY_BOOKMARK_TIMELINE: {
  bookmarkId: string;
  message: ChatMessage;
  index: number;
  excerpt: string;
  title: string | null;
}[] = [];

/** Nearest scrollable ancestor of `el` below (and excluding) `stopAt` —
 *  i.e. the virtual list's own scroll container. Jump centering targets THIS
 *  element only: a bare scrollIntoView also scrolls every scrollable
 *  ancestor (app shell panes), which can leave the row visually off even
 *  though "something" scrolled. */
function findScrollParent(el: Element, stopAt: Element): HTMLElement | null {
  let cur: HTMLElement | null = el.parentElement;
  while (cur && cur !== stopAt) {
    const oy = getComputedStyle(cur).overflowY;
    if ((oy === "auto" || oy === "scroll") && cur.scrollHeight > cur.clientHeight + 4) return cur;
    cur = cur.parentElement;
  }
  return null;
}

/** True when an inner vertical scroll container (fenced code block, bounded
 *  ProcessViewport, etc.) between `target` and `stopAt` still has upward scroll
 *  room (`scrollTop > 1`). The outermost scroller below `stopAt` is LegendList's
 *  own viewport and is excluded so upward gestures on the chat stream itself
 *  immediately pause bottom-following. */
function hasInnerUpwardScroller(target: EventTarget | null, stopAt: Element): boolean {
  if (!(target instanceof Node)) return false;
  let cur: HTMLElement | null =
    target instanceof HTMLElement ? target : target.parentElement;
  const scrollers: HTMLElement[] = [];
  while (cur && cur !== stopAt) {
    const oy = getComputedStyle(cur).overflowY;
    if ((oy === "auto" || oy === "scroll") && cur.scrollHeight > cur.clientHeight + 2) {
      scrollers.push(cur);
    }
    cur = cur.parentElement;
  }
  for (let i = 0; i < scrollers.length - 1; i++) {
    if (scrollers[i].scrollTop > 1) return true;
  }
  return false;
}

/** Preserve a user-typed message's single line breaks when rendering through
 *  Markdown: a lone "\n" is a soft break that markdown collapses to a space,
 *  so every newline that is NOT part of a blank-line gap ("\n\n") becomes a
 *  hard break ("  \n"). Purely a display transform — the stored text and the
 *  copy/edit flows keep the raw "\n". */
function preserveUserLineBreaks(text: string): string {
  return text.replace(/\n(?!\n)/g, "  \n");
}

/** Distance from the bottom (px) under which the list is considered "at the
 *  bottom" - the jump-to-bottom button is hidden, and new content auto-follows.
 *  The button appears once the user scrolls more than this far below the
 *  latest content, i.e. as soon as they scroll up past one screenful. */
const NEAR_BOTTOM_THRESHOLD = 80;

/** Pixel distance from the top of the scroll surface that triggers loading
 *  one page of older messages. On the desktop a couple of rows is enough —
 *  the IPC fetch is near-instant. On the phone the page crosses the network
 *  (a fast flick travels thousands of px in one gesture), so the trigger
 *  fires a full screen early to keep older content ready before the user
 *  reaches the wall. Either way the fetch is async and the store dedupes
 *  concurrent calls. */
const NEAR_TOP_THRESHOLD = isWebTransport ? 1200 : 120;

/** Slack (px) for the timeline's active-dash walk: a user message counts as
 *  "scrolled past" once its item top is within this distance of the viewport
 *  top, so the dash flips as the row's head clears the top edge instead of
 *  requiring an exact overlap. */
const ACTIVE_DASH_LEAD = 24;

/** Format a wall-clock ms timestamp as HH:MM:SS (local time). */
function fmtClock(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** Format a wall-clock ms timestamp as a full local date-time string
 *  "YYYY-MM-DD HH:MM:SS". Used for the user-bubble hover tooltip so the user
 *  can see exactly when a prompt was sent. */
function fmtFullDateTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** Format a duration (ms) as a compact human string:
 *  < 1s → "<1s", < 60s → "12.3s", < 60m → "1m 23s", else → "1h 05m". */
function fmtDuration(ms: number): string {
  if (ms < 1000) return "<1s";
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  if (m < 60) return `${m}m ${String(s).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  const mm = m % 60;
  return `${h}h ${String(mm).padStart(2, "0")}m`;
}

/** Per-turn stat row shown ABOVE the first assistant message of a turn:
 *  "14:32:05 · 12.3s". While the turn is still streaming
 *  (turnMeta.endedAt undefined) the duration ticks live; once the turn ends it
 *  freezes at its final value.
 *
 *  IMPORTANT: the live duration is driven by `useNow` (a single app-wide
 *  1s interval shared via useSyncExternalStore), NOT a component-local
 *  setInterval. This component renders inside a LegendList virtualized item,
 *  and during streaming the list recycles/remounts its containers on nearly
 *  every delta flush. A local setInterval would be torn down by each remount's
 *  cleanup before its first 1000ms tick ever fires - leaving the duration
 *  stuck at "<1s" for the whole turn. The global clock survives remounts.
 *
 *  方案A「脉络」: a slim LEFT-ALIGNED row hugging where the turn's spine
 *  will settle (no more centered pill + flanking rules). While the turn is
 *  live it leads with the equalizer glyph (.live-eq); when the turn ends the
 *  row reads as the quiet meta line above the reply. Used for the pure-text /
 *  pending / live-opener turn shapes — turns WITH a process surface render
 *  TurnPanel's own header instead (same visual language, collapsible). */
function TurnStatRow({
  meta,
  op,
  leadingAvatar,
}: {
  meta: TurnMeta;
  /** Newest RUNNING tool of this turn — drives the live current-operation
   *  ticker. Null/undefined shows the equalizer alone (waiting for the model,
   *  or between commands). */
  op?: ToolUseBlock | null;
  /** Optional leading avatar for Bot contact reply headers. */
  leadingAvatar?: React.ReactNode;
}) {
  const { t } = useI18n();
  // Only subscribe to the global ticker while the turn is still running -
  // frozen turns compute a static duration and pay nothing.
  const live = meta.endedAt === undefined;
  const now = useNow(live);
  const end = meta.endedAt ?? now;
  const duration = Math.max(0, end - meta.startedAt);

  return (
    <div className="-ml-[7px] flex min-w-0 items-center gap-1.5 rounded-lg px-[7px] py-1 text-content-subtle [font-size:var(--chat-fs-xs)]">
      {leadingAvatar}
      {/* Which model is running THIS turn — avatar + name on the left, matching
          TurnPanel's header. Absent for turns with no recorded model. */}
      <ModelBadge model={meta.model} />
      {live && (
        <span className="live-eq shrink-0" data-tempo={op ? undefined : "slow"} aria-hidden>
          <span />
          <span />
          <span />
        </span>
      )}
      <span className="shrink-0 tabular-nums">{fmtClock(meta.startedAt)}</span>
      <span className="shrink-0 opacity-60">·</span>
      <span className="shrink-0 tabular-nums">{fmtDuration(duration)}</span>
      {/* Live current-operation ticker — rolls like a slot machine as the agent
          moves between commands. This is the ONE surface carrying live progress
          in the flat streaming layout, so the ticker belongs here (not only
          inside the process card). Between commands (and before the first one)
          the ticker renders nothing, so a placeholder keeps the row from
          looking like it dropped a field. Phrasing content only, inline. */}
      {live &&
        (op ? (
          <CurrentOpTicker op={op} turnActive />
        ) : (
          <span className="min-w-0 truncate border-l border-edge pl-2 text-content-subtle">
            {t("chatStream.waitingModel")}
          </span>
        ))}
    </div>
  );
}


/** 回合底部文档页脚元信息（方案 C：纯单色文字 · 模型名 · 用时 · 本轮 Token 消耗）。
 *  鼠标悬浮在 Token 数字上可查看输入 / 输出 / 缓存等细分用量。 */
function TurnFooterMeta({
  meta,
  usage,
  className,
}: {
  meta?: TurnMeta;
  usage?: TurnUsageDetail | null;
  className?: string;
}) {
  const { t } = useI18n();
  const modelName = modelDisplayName(meta?.model);
  const duration =
    meta?.endedAt !== undefined ? Math.max(0, meta.endedAt - meta.startedAt) : null;
  const hasUsage = usage != null;
  if (!modelName && duration === null && !hasUsage) return null;

  const items: ReactNode[] = [];
  if (modelName) {
    items.push(
      <span key="model" className="truncate text-content-muted">
        {modelName}
      </span>,
    );
  }
  if (duration !== null) {
    items.push(
      <span key="duration" className="shrink-0 tabular-nums">
        {fmtDuration(duration)}
      </span>,
    );
  }
  if (usage) {
    const tokenText = t("chatStream.tokensUsed", { n: fmtTokens(usage.totalTokens) });
    items.push(
      <span
        key="tokens"
        className="group/tok relative inline-flex shrink-0 items-center"
        aria-label={tokenText}
      >
        <span className="cursor-default tabular-nums transition-colors hover:text-content-muted">
          {tokenText}
        </span>
        <span
          role="tooltip"
          className="pointer-events-none absolute bottom-full right-0 z-30 mb-2 min-w-[168px] translate-y-0.5 whitespace-nowrap rounded-lg border border-edge/80 bg-surface-card px-2.5 py-2 text-[11px] leading-relaxed text-content opacity-0 shadow-card transition-[opacity,transform] duration-150 group-hover/tok:translate-y-0 group-hover/tok:opacity-100"
        >
          <span className="mb-1 block border-b border-edge/60 pb-1 font-medium text-content">
            {t("chatStream.tokenDetail.title")}
          </span>
          <span className="flex justify-between gap-4 tabular-nums">
            <span className="text-content-subtle">{t("chatStream.tokenDetail.input")}</span>
            <span>{fmtTokens(usage.inputTokens)}</span>
          </span>
          <span className="flex justify-between gap-4 tabular-nums">
            <span className="text-content-subtle">{t("chatStream.tokenDetail.output")}</span>
            <span>{fmtTokens(usage.outputTokens)}</span>
          </span>
          {usage.cacheReadTokens > 0 && (
            <span className="flex justify-between gap-4 tabular-nums">
              <span className="text-content-subtle">{t("chatStream.tokenDetail.cacheRead")}</span>
              <span>{fmtTokens(usage.cacheReadTokens)}</span>
            </span>
          )}
          {usage.cacheCreationTokens > 0 && (
            <span className="flex justify-between gap-4 tabular-nums">
              <span className="text-content-subtle">{t("chatStream.tokenDetail.cacheWrite")}</span>
              <span>{fmtTokens(usage.cacheCreationTokens)}</span>
            </span>
          )}
          {usage.subagentTokens > 0 && (
            <span className="flex justify-between gap-4 tabular-nums">
              <span className="text-content-subtle">{t("chatStream.tokenDetail.subagent")}</span>
              <span>{fmtTokens(usage.subagentTokens)}</span>
            </span>
          )}
          <span className="mt-1 flex justify-between gap-4 border-t border-edge/60 pt-1 font-medium tabular-nums">
            <span>{t("chatStream.tokenDetail.total")}</span>
            <span>{fmtTokens(usage.totalTokens)}</span>
          </span>
        </span>
      </span>,
    );
  }

  return (
    <span
      className={cn(
        "inline-flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] leading-none text-content-subtle",
        className,
      )}
    >
      {items.map((node, idx) => (
        <span key={idx} className="inline-flex min-w-0 items-center gap-x-2">
          {idx > 0 && (
            <span className="shrink-0 opacity-40" aria-hidden>
              ·
            </span>
          )}
          {node}
        </span>
      ))}
    </span>
  );
}

/** 运行台账的台头（运行中态，方案 B 极简社论导轨）。
 *  模型与完成态用时在正文底部复制按钮右侧，运行中台头保留状态点 + 步数 + 实时用时 + 实时操作 + 折叠箭头。 */
function LiveLedgerHead({
  turnMeta,
  blocks,
  open,
  onToggle,
  leadingAvatar,
}: {
  turnMeta?: TurnMeta;
  blocks: Block[];
  open: boolean;
  onToggle: () => void;
  leadingAvatar?: React.ReactNode;
}) {
  const { t } = useI18n();
  const now = useNow(true);
  const duration =
    turnMeta?.startedAt !== undefined ? Math.max(0, now - turnMeta.startedAt) : null;
  const runningTool = newestRunningTool(blocks);
  const stepCount = blocks.filter((b) => b.kind === "tool_use").length;

  return (
    <button
      type="button"
      className="chat-ledger-head"
      onClick={onToggle}
      aria-expanded={open}
    >
      {leadingAvatar}
      <IconLoader2 size={12} className="shrink-0 animate-spin text-accent" />
      <span className="chat-ledger-live shimmer-text">
        {stepCount > 0
          ? t("chatStream.liveStepProgress", { n: stepCount })
          : t("chatStream.ledgerRunning")}
      </span>
      {duration !== null && (
        <>
          <span className="shrink-0 opacity-50">·</span>
          <span className="shrink-0 tabular-nums text-content-subtle">
            {fmtDuration(duration)}
          </span>
        </>
      )}
      <CurrentOpTicker op={runningTool} turnActive />
      <Chevron open={open} className="shrink-0" />
    </button>
  );
}

/** Newest RUNNING tool among the given blocks — what the live summary row's
 *  operation ticker shows. Reverse scan so the newest wins; thinking blocks
 *  never qualify (no execution status). Shared by every surface that renders a
 *  live turn summary (spine rows, ops cards, pending rows). */
function newestRunningTool(blocks: readonly Block[]): ToolUseBlock | null {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b.kind === "tool_use" && b.status === "running") return b;
  }
  return null;
}

/** Placeholder message for the pre-rendered live-segment row (see RenderItem's
 *  `liveSpine`). Shared as one constant so every accumulated segment row
 *  reuses the same object identity — it is never rendered. */
const LIVE_SPINE_SENTINEL_MESSAGE: ChatMessage = {
  id: "__live_spine__",
  sessionId: "",
  role: "assistant",
  blocks: [],
  createdAt: 0,
};

/** Whether a block is "procedural" (model process: thinking / tool calls) —
 *  the surface that gets hidden inside a TurnPanel — vs "display" (text /
 *  plan / turn-files / error / attachment) which stays visible to the user.
 *  NOTE: this predicate describes PANEL MEMBERSHIP, not the process/reply
 *  boundary — the boundary anchors only on real tool calls (see
 *  groupMessagesForRender); a post-tool thinking block must not swallow the
 *  reply text that preceded it. */
function isProceduralBlock(b: Block): b is ProceduralBlock {
  return b.kind === "thinking" || b.kind === "tool_use";
}

/** Meta / bookkeeping tools update the model's own task list. They get invoked
 *  any time the model ticks a todo item — frequently as the LAST action of a
 *  turn, right as it finishes writing its answer — so they must not anchor the
 *  process/reply split (see groupMessagesForRender): treating TaskUpdate as the
 *  boundary would fold everything before it, often the bulk of the reply, into
 *  the hidden TurnPanel and leave only the text after it visible. They still
 *  belong to the process surface, so they're routed into the panel explicitly. */
const META_TOOL_NAMES = new Set(["TaskUpdate", "TaskCreate", "TodoWrite"]);

function isMetaToolBlock(b: Block): boolean {
  return b.kind === "tool_use" && META_TOOL_NAMES.has(b.toolName);
}

/** 运行中过程收拢（2026-09-30）时仍单独可见的工具卡：交互决策点（问询、
 *  计划审批）与子代理派发。其余工具卡（Read/Write/Bash/Glob/Grep/Web/MCP/
 *  Skill/元工具）与思考行在收拢态隐藏——台头的实时操作 ticker 与「N 步」
 *  仍实时反映它们，点击台头展开全量流。 */
const PROCESS_COLLAPSE_VISIBLE_TOOLS = new Set([
  "Task", "task",
  "AskUserQuestion",
  "EnterPlanMode",
  "ExitPlanMode",
]);

/** Whether a block hides when the live turn's process surface is collapsed:
 *  thinking rows and ordinary tool cards. Display blocks (text / plan /
 *  turn-files / error / attachments…) and the interactive tools above always
 *  stay visible — they are content or decisions, not process noise. */
function isProcessCollapsibleBlock(b: Block): boolean {
  if (b.kind === "thinking") return true;
  if (b.kind === "tool_use") return !PROCESS_COLLAPSE_VISIBLE_TOOLS.has(b.toolName);
  return false;
}

/** Render item after turn-level grouping. A `turnGroup` bundles a whole
 *  turn: its process blocks (hidden behind a TurnPanel header) plus any
 *  reply text that should stay visible below the panel. The precomputed
 *  isStreamingTail / isTurnTail flags carry per-message semantics into the
 *  grouped dimension:
 *  - isStreamingTail: this item is the live streaming end of the running turn.
 *  - isTurnTail: this item is the LAST assistant item of a COMPLETED turn
 *    (the turn ended, and the next item is a user message or the stream end).
 *    Drives the copy button - we only show copy on a finished turn's final
 *    assistant message, not on every intermediate assistant message. */
type RenderItem =
  | {
      kind: "single";
      msg: ChatMessage;
      isStreamingTail: boolean;
      isTurnTail: boolean;
      /** True on user messages that open a new turn following prior assistant output. */
      isTurnLead?: boolean;
      /** Live-turn flat row that is NOT the turn's first visible row. Renders
       *  with the block-gap top margin instead of the full assistant row gap:
       *  a mid-turn seam (tool card → next narration) then measures the same
       *  as the intra-row text→card gap (card pb + row mt == block gap +
       *  card pt) instead of jumping up a tier every other row. The turn's
       *  opener keeps the full row gap so turn-to-turn separation is
       *  unchanged. */
      tightTop?: boolean;
      /** Precomputed unique list key for LIVE-turn rows. One message can
       *  legitimately split into several single rows (display → foldable →
       *  display interleaving), so the bare msg.id collides; the live branch
       *  disambiguates occurrences with an #n suffix. Absent everywhere else
       *  — keyExtractor falls back to msg.id. */
      liveKey?: string;
      /** True on rows emitted by the LIVE streaming partition (assistant
       *  narration / display rows of the running turn). Drives the 方案A
       *  entrance animation (.chat-enter): new rows float in as they arrive
       *  mid-stream, while historical rows mount statically. */
      live?: boolean;
      /** 方案A live segment: the whole bracketed run (its rows + the
       *  streaming caret) pre-rendered as ONE element. Set by the accumulation
       *  pass right before the list — rows carrying it skip MessageRow
       *  entirely. `msg` is then an unused placeholder (see
       *  LIVE_SPINE_SENTINEL_MESSAGE) kept only to satisfy the single-item
       *  shape. */
      liveSpine?: React.ReactNode;
      /** Scheme B Bot Worker timeline rail metadata (computed at the end of
       *  `groupMessagesForRender`): connects `TurnPanel → bot-worker row(s) →
       *  following reply` with one continuous 1.5px left guide line. */
      workerRail?: "worker" | "reply";
      workerRailStart?: boolean;
      workerRailEnd?: boolean;
    }
  | {
      // Live-turn cross-message fold run: contiguous FOLDABLE blocks
      // (batch tools / MCP / skills) merged ACROSS assistant
      // messages into ONE ops card while the turn streams. The agent loop
      // emits one assistant message per think→act cycle, so per-message
      // grouping spawns a tiny card per cycle; this kind renders the whole
      // run as a single BatchToolGroup. Exists only in the live layout —
      // the completed turn folds everything into a turnGroup/TurnPanel.
      kind: "opsGroup";
      blocks: ProceduralBlock[];
      /** Display blocks the anchoring message emitted BEFORE its first
       *  foldable block (e.g. a narration line whose tool_use landed a beat
       *  later). Rendered above the ops card, inside the same spine node. */
      leading?: Block[];
      /** Id of the first contributing message. Stable across re-runs while
       *  the run grows (runs only append), so LegendList recycling keeps the
       *  group's expand/collapse state alive during streaming. */
      anchorId: string;
      /** Unique list key — two runs can share one anchor message (tool →
       *  narration → tool inside one message), so the bare `ops:${anchorId}`
       *  collides; occurrences get an #n suffix. See the live partition in
       *  groupMessagesForRender. */
      liveKey?: string;
      /** True only on the stream's LAST live row (drives the tail loader
       *  spinner). Exactly one live row carries it — a fold run can absorb
       *  the tail message's blocks, so flagging by message id would leave
       *  the stream with no spinner (or two, when a message splits). */
      isStreamingTail: boolean;
      /** The turn's meta when this group is the turn's FIRST live row (the
       *  opener message contributed only foldable blocks, so no single row
       *  would render the "开始 · 用时" stat). */
      turnMeta?: TurnMeta;
      tightTop?: boolean;
    }
  | {
      // Live-turn cross-message edit run: consecutive same-operation Edit or
      // Write rows (fileEditRowInfo — isFoldableBlock=false, so they never join
      // the ops capsule) merged ACROSS assistant messages into ONE single-line
      // file-chip row while the turn streams. The agent loop emits one message
      // per think→act cycle, and models often fire several edits across files
      // back-to-back — per-message rows would stretch the stream vertically.
      // Exists only in the live layout — the completed turn folds everything
      // into a turnGroup/TurnPanel, where groupBlocks re-derives the same
      // runs over the flat list.
      kind: "editRun";
      blocks: ToolUseBlock[];
      /** Id of the first contributing message — stable while the run grows
       *  (runs only append), so LegendList recycling keeps the group's
       *  expand state alive during streaming. Mirrors opsGroup.anchorId. */
      anchorId: string;
      /** Precomputed unique list key (`edit:<anchorId>`, #n-suffixed on
       *  repeats) — see the live partition in groupMessagesForRender. */
      liveKey?: string;
      tightTop?: boolean;
    }
  | {
      // Live-turn cross-message read run: consecutive Read rows merged ACROSS
      // assistant messages into ONE single-line file-chip row while the turn
      // streams, mirroring editRun.
      kind: "readRun";
      blocks: ToolUseBlock[];
      anchorId: string;
      liveKey?: string;
      tightTop?: boolean;
    }
  | {
      // Live-turn cross-message command run: consecutive Bash/PowerShell rows
      // merged ACROSS assistant messages into ONE single-line summary row while
      // the turn streams.
      kind: "bashRun";
      blocks: ToolUseBlock[];
      anchorId: string;
      liveKey?: string;
      tightTop?: boolean;
    }
  | {
      // Live-turn cross-message same-type generic tool run (Grep, Glob,
      // WebSearch, WebFetch, ls, Skill, MCP tools, etc.): consecutive calls of
      // the same tool merged ACROSS assistant messages into ONE single-line
      // collapsible summary row while the turn streams.
      kind: "toolRun";
      blocks: ToolUseBlock[];
      anchorId: string;
      liveKey?: string;
      tightTop?: boolean;
    }
  | {
      kind: "turnGroup";
      /** The turn's process surface, in order: thinking, tool calls, AND any
       *  text the model emitted between tools (e.g. "let me read this first").
       *  Everything up to and including the LAST tool call goes here, plus
       *  thinking blocks wherever they land (they never anchor the split).
       *  Fed to TurnPanel (hidden behind the header). Empty for turns with
       *  neither tools nor thinking. */
      panelBlocks: Block[];
      /** Messages carrying the turn's DISPLAY blocks — only what comes AFTER
       *  the last tool call (the final reply text, plus plan / turn-files /
       *  error / attachment). Rendered below the panel, always visible.
       *  Empty for pure-tool turns (plan mode, interrupts). */
      textMsgs: ChatMessage[];
      turnMeta?: TurnMeta;
      isStreamingTail: boolean;
      isTurnTail: boolean;
      /** True when this turn starts directly after a prior assistant turn or
       *  Bot worker card (no intervening user message — e.g. Bot worker-report
       *  wakeup), so it renders with a clean turn separator above it. */
      followsAssistant?: boolean;
    }
  | {
      // Synthesized turn-separator pill shown between send and the first
      // assistant content block. Not a real message - it's derived in
      // groupMessagesForRender from runningTurnStartedAt so the user sees
      // immediate running feedback (the pill carries its own accent pulse
      // dot while live) before any token lands. Disappears the moment a
      // real assistant turnMeta appears.
      kind: "pendingTurn";
      turnMeta: TurnMeta;
      followsAssistant?: boolean;
    }
  | {
      // 方案A live segment bookends. The LIVE partition brackets the turn's
      // step rows with these two zero-height sentinels; the list renderer
      // accumulates every row between them into ONE `.chat-turn` wrapper so
      // the running turn carries the same two-state root as the completed
      // shape. 全程卡内（2026-09-11）：支架覆盖回合全部行（工具、思考、模型
      // 叙述与流式中的最终回复），不再有平铺在卡外的尾随行。Sentinels are
      // consumed by the accumulation pass and never reach a renderer.
      kind: "liveSpineStart";
      turnMeta?: TurnMeta;
      followsAssistant?: boolean;
    }
  | {
      kind: "liveSpineEnd";
    };

/** Whether the assistant message at index `i` is the tail of a COMPLETED turn:
 *  the turn is not still running (either because a later user message started
 *  a new turn, or because the stream ended and isRunning is false), AND the
 *  next message is not another assistant message of the same turn. In
 *  practice: it's an assistant message followed by a user message, or the
 *  last assistant message when no turn is running. */
function isCompletedTurnTail(
  messages: ChatMessage[],
  i: number,
  isRunning: boolean,
): boolean {
  const m = messages[i];
  if (!m || m.role !== "assistant") return false;
  // If this is the very last message, the turn is completed only when nothing
  // is running.
  if (i === messages.length - 1) return !isRunning;
  // Otherwise the turn is completed when the next message starts a new turn
  // (a user prompt) - the assistant run that ended here is finalized.
  const next = messages[i + 1];
  return next?.role === "user";
}

/** Pull every per-turn "footer card" block out of the given messages and
 *  return them separately. Two kinds qualify:
 *   - `turn-files` ("本轮修改了 N 个文件") — strictly a per-turn summary footer
 *     and must ALWAYS render as the turn's LAST visible item, after all the
 *     model's reply text;
 *   - `plan` (approved plan card) — belongs at the turn's end too, ABOVE the
 *     turn-files card ("本轮修改" sits below the plan), and still at the very
 *     bottom when the turn has no modified-files card.
 *
 *  The store attaches these blocks to whatever assistant message was current
 *  at the time their events landed (array-last at turn.files / the trailing
 *  open-turn message at plan.update), but a turn's reply can span multiple
 *  assistant messages and a carrying message may also hold earlier reply text
 *  or tool calls. A plan block in particular almost always sits BEFORE the
 *  last tool call in the timeline (plan mode = research → plan → execute), so
 *  without extraction it would fold into the process panel and vanish. This
 *  helper is the single source of truth for the extraction: the completed-turn
 *  branch and the orphan branch call it, so both cards stay pinned to the
 *  turn's end in the FROZEN (post-turn) view regardless of event ordering.
 *  The LIVE streaming branch deliberately does NOT call it — footer cards stay
 *  inline on their host message while the turn runs (see the isStreamingTail
 *  branch below for why). Returns the cleaned messages (dropping any left
 *  empty by the extraction) plus the extracted blocks in their original order,
 *  plans and files kept separate so callers can order plan → files. Pure — no
 *  mutation of the input array. */
function extractFooterBlocks(msgs: ChatMessage[]): {
  cleaned: ChatMessage[];
  plans: Block[];
  files: Block[];
} {
  const plans: Block[] = [];
  const files: Block[] = [];
  const cleaned = msgs
    .map((msg) => {
      const planBlocks = msg.blocks.filter((b) => b.kind === "plan");
      const fileBlocks = msg.blocks.filter((b) => b.kind === "turn-files");
      if (planBlocks.length === 0 && fileBlocks.length === 0) return msg;
      plans.push(...planBlocks);
      files.push(...fileBlocks);
      return {
        ...msg,
        blocks: msg.blocks.filter((b) => b.kind !== "plan" && b.kind !== "turn-files"),
      };
    })
    .filter((msg) => msg.blocks.length > 0); // drop messages left empty by the extraction
  return { cleaned, plans, files };
}

/** Group the raw message stream into render items at the TURN level. Every
 *  assistant message belonging to one turn (from the turn-opener carrying
 *  `turnMeta` up to the next turn-opener or a user message) is merged into a
 *  single `turnGroup`: all thinking/tool_use blocks fold into the TurnPanel
 *  (process, hidden by default), while text/plan/turn-files reply blocks stay
 *  visible below it.
 *
 *  Turn boundaries follow the same heuristic the store uses: a message that
 *  carries a fresh `turnMeta` (the opener) starts a new turn. Pure function
 *  over the message list — no store mutation. */
function groupMessagesForRender(
  messages: ChatMessage[],
  isRunning: boolean,
  /** Send-time anchor (runningTurnStartedAt[sid]) used to synthesize a
   *  pendingTurn row before the first assistant block arrives. Undefined
   *  when no turn is in flight or the anchor wasn't stamped. */
  runningTurnStartedAt?: number,
  /** Send-time model anchor (runningTurnModelBySession[sid]) carried onto the
   *  synthesized pendingTurn row, so the model is visible from the first frame
   *  after send — before any assistant block has landed. */
  runningTurnModel?: string,
  /** Quote-reply references (runningTurnReplyToBySession[sid]) carried onto
   *  the synthesized pendingTurn row so the IM-style quote bar appears
   *  immediately when a Bot wakes up to report a Worker's completion. */
  runningTurnReplyTo?: TurnReplyQuote[],
): RenderItem[] {
  const items: RenderItem[] = [];

  // Per-turn accumulator: the turn's blocks in arrival order, each tagged
  // with its source message. We keep the full timeline (procedural + text)
  // and only decide the process/reply split at flush time — once we know
  // where the LAST tool call landed. Everything up to and including that
  // last tool (and any text woven between tools) is process → panel;
  // anything after it is the final reply → visible below the panel.
  type TimedBlock = { block: Block; msg: ChatMessage };
  let turnBlocks: TimedBlock[] = [];
  let turnMeta: TurnMeta | undefined;
  /** Index (into `messages`) of the last raw message added to the open turn
   *  — used to derive isStreamingTail / isTurnTail. */
  let lastTurnMsgIndex = -1;
  let hasOpenTurn = false;

  const prevItemIsNonUserTurn = (): boolean => {
    const prev = items[items.length - 1];
    if (!prev) return false;
    if (prev.kind === "turnGroup" || prev.kind === "liveSpineEnd") return true;
    if (prev.kind === "single") {
      if (prev.msg.role === "assistant") return true;
      if (
        prev.msg.role === "system" &&
        (prev.msg.blocks[0]?.kind === "bot-worker" || prev.msg.blocks[0]?.kind === "bot-delegation")
      ) {
        return true;
      }
    }
    return false;
  };

  const flush = () => {
    if (!hasOpenTurn) return;
    const lastMsg = messages[lastTurnMsgIndex];
    const isStreamingTail =
      isRunning && !!lastMsg && lastMsg.role === "assistant" && lastTurnMsgIndex === messages.length - 1;
    const isTurnTail =
      !!lastMsg && lastMsg.role === "assistant" && isCompletedTurnTail(messages, lastTurnMsgIndex, isRunning);

    // LIVE turn → flat output. While the turn is still streaming we do NOT
    // group its messages into a turnGroup — the user watches the RAW stream
    // in arrival order (narration text, tool cards, reply text all inline),
    // and the process/result split is applied only once the turn completes
    // (the regroup below folds the process into the panel and leaves the
    // post-last-tool reply visible). A narration text and its tool_use also
    // arrive as SEPARATE events (claude sends text and tool_use as
    // independent assistant messages; the tool attaches to the narration
    // message only when its tool.use lands), so grouping during streaming
    // would briefly classify the narration as the final reply (it sits after
    // the previous tool), then yank it back into the panel when its tool
    // arrives — a visible flicker. Emit every message of the live turn as
    // its own single item instead; each message's own MessageBlocks still
    // folds consecutive batch tools into one card.
    if (isStreamingTail) {
      // LIVE turn → block-level grouping. The turn's blocks are partitioned
      // in arrival order into two row kinds: contiguous FOLDABLE runs
      // (batch tools / MCP / skills — see isFoldableBlock) merge
      // ACROSS assistant messages into a single opsGroup card, while display
      // blocks (narration text, images, plan / turn-files / error,
      // AskUserQuestion …) emit as per-message single items. The agent loop
      // emits one assistant message per think→act cycle, so per-message
      // grouping spawns a tiny "N 个操作" card per cycle; merging at the
      // block level turns the whole burst into ONE card (broken only by the
      // model's narration, which must stay readable).
      //
      // Footer cards (plan / turn-files) are NOT extracted to the stream's
      // end here: re-pinning a live plan card to the bottom meant every
      // newly streamed message landed ABOVE it, pushing it further down
      // while maintainScrollAtEnd kept re-snapping scroll to the moving end
      // — the card visibly jumped on each delta ("闪烁"), especially during
      // post-approval execution and plan revision, where output keeps
      // flowing long after the card appeared. Keeping the card inline on
      // its host message gives it a stable position: new content appends
      // BELOW it and scrolls past naturally. When the turn completes, the
      // branch below re-runs the footer extraction and pins the frozen
      // cards to the turn's end in one coherent re-layout (the turn
      // collapses into a panel at that moment anyway).
      //
      // Classification is per-BLOCK, so a narration message never changes
      // identity when its tool_use lands (the tool joins the adjacent run;
      // the text row stays put) — the flicker the old all-flat layout
      // guarded against cannot reappear.
      type LiveRow =
        | {
            kind: "ops";
            blocks: ProceduralBlock[];
            anchorId: string;
            key: string;
            /** Display blocks this same message contributed BEFORE the run
             *  opened (e.g. a narration line whose tool_use landed later).
             *  They stay visible directly above the ops card instead of
             *  being dropped, which also makes the message land in the
             *  opsGroup branch — where the 方案A spine lives. */
            leading?: Block[];
          }
        | {
            // Consecutive same-operation Edit/Write rows merged into ONE
            // single-line file-chip group (EditRunRow). No leading absorption:
            // buffered narration flushes as its own row first, so arrival
            // order stays intact.
            kind: "editRun";
            blocks: ToolUseBlock[];
            anchorId: string;
            key: string;
          }
        | {
            // Consecutive Read rows merged into ONE single-line file-chip
            // group (ReadRunRow), mirroring editRun.
            kind: "readRun";
            blocks: ToolUseBlock[];
            anchorId: string;
            key: string;
          }
        | {
            // Consecutive command rows merged into ONE single-line summary group
            // (BashRunRow), mirroring editRun/readRun.
            kind: "bashRun";
            blocks: ToolUseBlock[];
            anchorId: string;
            key: string;
          }
        | {
            // Consecutive same-type generic tool rows (Grep, Glob, WebSearch,
            // MCP, etc.) merged into ONE single-line summary group (ToolRunRow).
            kind: "toolRun";
            blocks: ToolUseBlock[];
            anchorId: string;
            key: string;
          }
        | { kind: "msg"; msg: ChatMessage; blocks: Block[]; key: string };
      const rows: LiveRow[] = [];
      let openOps: { blocks: ProceduralBlock[]; anchorId: string; leading: Block[] } | null = null;
      // Open same-operation edit run — mirror of openOps for Edit/Write diff rows
      // (fileEditRowInfo: isFoldableBlock=false, so they never join a
      // capsule). Runs extend across consecutive calls of the SAME operation
      // (`"edit"` or `"write"`); a different operation or any display block
      // breaks them.
      let openEdit: { blocks: ToolUseBlock[]; anchorId: string; opKind: FileEditOpKind } | null = null;
      let openRead: { blocks: ToolUseBlock[]; anchorId: string } | null = null;
      let openBash: { blocks: ToolUseBlock[]; anchorId: string } | null = null;
      let openTool: { blocks: ToolUseBlock[]; anchorId: string; toolKey: string } | null = null;
      let curMsg: ChatMessage | null = null;
      let curBlocks: Block[] = [];
      // Occurrence counters for unique row keys. One message CAN split into
      // several runs (display → foldable → display → foldable …), so keys are
      // disambiguated with an #n suffix; the first occurrence keeps the bare
      // id so the tail msg row's key still survives the live→completed
      // re-layout. LegendList recycles cells by key, and duplicate keys drove
      // one recycled cell with two different block kinds — the 2026-09-08
      // black screen.
      const opsSeq = new Map<string, number>();
      const editSeq = new Map<string, number>();
      const readSeq = new Map<string, number>();
      const bashSeq = new Map<string, number>();
      const toolSeq = new Map<string, number>();
      const msgSeq = new Map<string, number>();
      const flushOps = () => {
        if (openOps && (openOps.blocks.length > 0 || openOps.leading.length > 0)) {
          const n = opsSeq.get(openOps.anchorId) ?? 0;
          opsSeq.set(openOps.anchorId, n + 1);
          rows.push({
            kind: "ops",
            blocks: openOps.blocks,
            anchorId: openOps.anchorId,
            key: n === 0 ? `ops:${openOps.anchorId}` : `ops:${openOps.anchorId}#${n}`,
            ...(openOps.leading.length > 0 ? { leading: openOps.leading } : {}),
          });
        }
        openOps = null;
      };
      const flushEditRun = () => {
        if (openEdit && openEdit.blocks.length > 0) {
          const n = editSeq.get(openEdit.anchorId) ?? 0;
          editSeq.set(openEdit.anchorId, n + 1);
          rows.push({
            kind: "editRun",
            blocks: openEdit.blocks,
            anchorId: openEdit.anchorId,
            key: n === 0 ? `edit:${openEdit.anchorId}` : `edit:${openEdit.anchorId}#${n}`,
          });
        }
        openEdit = null;
      };
      const flushReadRun = () => {
        if (openRead && openRead.blocks.length > 0) {
          const n = readSeq.get(openRead.anchorId) ?? 0;
          readSeq.set(openRead.anchorId, n + 1);
          rows.push({
            kind: "readRun",
            blocks: openRead.blocks,
            anchorId: openRead.anchorId,
            key: n === 0 ? `read:${openRead.anchorId}` : `read:${openRead.anchorId}#${n}`,
          });
        }
        openRead = null;
      };
      const flushBashRun = () => {
        if (openBash && openBash.blocks.length > 0) {
          const n = bashSeq.get(openBash.anchorId) ?? 0;
          bashSeq.set(openBash.anchorId, n + 1);
          rows.push({
            kind: "bashRun",
            blocks: openBash.blocks,
            anchorId: openBash.anchorId,
            key: n === 0 ? `bash:${openBash.anchorId}` : `bash:${openBash.anchorId}#${n}`,
          });
        }
        openBash = null;
      };
      const flushToolRun = () => {
        if (openTool && openTool.blocks.length > 0) {
          const n = toolSeq.get(openTool.anchorId) ?? 0;
          toolSeq.set(openTool.anchorId, n + 1);
          rows.push({
            kind: "toolRun",
            blocks: openTool.blocks,
            anchorId: openTool.anchorId,
            key: n === 0 ? `tool:${openTool.anchorId}` : `tool:${openTool.anchorId}#${n}`,
          });
        }
        openTool = null;
      };
      const flushMsg = (force = false) => {
        // `force` (end of turn): always emit the buffered display-only message
        // so a trailing segment isn't swallowed as an ops run's leading row.
        if ((force || curBlocks.length > 0) && curMsg && (curBlocks.length > 0 || force)) {
          const n = msgSeq.get(curMsg.id) ?? 0;
          msgSeq.set(curMsg.id, n + 1);
          rows.push({
            kind: "msg",
            msg: curMsg,
            blocks: curBlocks,
            key: n === 0 ? curMsg.id : `${curMsg.id}#${n}`,
          });
        }
        curMsg = null;
        curBlocks = [];
      };
      for (const { block, msg } of turnBlocks) {
        // Classified BEFORE the foldable check on the un-narrowed Block —
        // isFoldableBlock's predicate excludes tool_use from its negative
        // branch, so an edit/read/command/generic-tool test after it can't type-check.
        const editRow = fileEditRowInfo(block);
        const readRow = editRow === null ? fileReadRowInfo(block) : null;
        const cmdRow = editRow === null && readRow === null ? fileCommandRowInfo(block) : null;
        const genericRow =
          editRow === null && readRow === null && cmdRow === null ? genericToolRowInfo(block) : null;
        if (editRow !== null) {
          // Same-operation Edit/Write row: extend the open run, or start a new one.
          // Runs only merge when ADJACENT — a different operation, a capsule
          // row, or a display block all break the run. While a run is open
          // no display blocks can be buffered (they flush it), so curMsg is
          // provably null here; the flushMsg guards are cheap invariants.
          flushOps();
          flushReadRun();
          flushBashRun();
          flushToolRun();
          if (openEdit && openEdit.opKind === editRow.opKind) {
            if (curMsg && curMsg !== msg) flushMsg();
            openEdit.blocks.push(editRow.block);
          } else {
            flushEditRun();
            // Buffered narration (this message's own or a prior message's)
            // emits as its own row BEFORE the run opens, keeping arrival
            // order: narration row, then the group row beneath it.
            flushMsg();
            openEdit = { blocks: [editRow.block], anchorId: msg.id, opKind: editRow.opKind };
          }
        } else if (readRow !== null) {
          // Read row: extend the open read run, or flush prior buffered
          // narration and start a new read run.
          flushOps();
          flushEditRun();
          flushBashRun();
          flushToolRun();
          if (openRead) {
            if (curMsg && curMsg !== msg) flushMsg();
            openRead.blocks.push(readRow.block);
          } else {
            flushMsg();
            openRead = { blocks: [readRow.block], anchorId: msg.id };
          }
        } else if (cmdRow !== null) {
          // Command row: extend the open bash run, or flush prior buffered
          // narration and start a new bash run.
          flushOps();
          flushEditRun();
          flushReadRun();
          flushToolRun();
          if (openBash) {
            if (curMsg && curMsg !== msg) flushMsg();
            openBash.blocks.push(cmdRow.block);
          } else {
            flushMsg();
            openBash = { blocks: [cmdRow.block], anchorId: msg.id };
          }
        } else if (genericRow !== null) {
          // Generic same-type tool row (Grep, Glob, WebSearch, MCP, etc.):
          // extend the open run when the normalized tool kind matches, or
          // flush prior buffered narration and start a new run.
          flushOps();
          flushEditRun();
          flushReadRun();
          flushBashRun();
          if (openTool && openTool.toolKey === genericRow.toolKey) {
            if (curMsg && curMsg !== msg) flushMsg();
            openTool.blocks.push(genericRow.block);
          } else {
            flushToolRun();
            flushMsg();
            openTool = { blocks: [genericRow.block], anchorId: msg.id, toolKey: genericRow.toolKey };
          }
        } else if (isFoldableBlock(block)) {
          // A capsule row between two edit/read/bash/tool rows breaks the run: only
          // truly adjacent rows merge (2026-11-18, user call).
          flushEditRun();
          flushReadRun();
          flushBashRun();
          flushToolRun();
          // Foldable blocks merge ACROSS assistant messages: the agent loop
          // emits one message per think→act cycle, so per-message grouping
          // would spawn a tiny card per cycle. They also absorb any display
          // blocks already buffered for their own message as `leading`, so a
          // narration + tool pair stays one row (and one live-segment node).
          if (!openOps) {
            openOps = { blocks: [], anchorId: msg.id, leading: [] };
            if (curMsg === msg) {
              openOps.leading = curBlocks;
              curMsg = null;
              curBlocks = [];
            } else if (curMsg) {
              // 前置的展示消息来自不同 message，必须先于当前 opsGroup 发射，
              // 保证时序（先到达的普通文字在上方，后续的工具执行在下方）。
              flushMsg();
            }
          } else if (curMsg) {
            // A display message was buffered when this run opened without
            // absorbing it (different message) — it is its own row.
            flushMsg();
          }
          openOps.blocks.push(block);
        } else {
          // Display block: flush the open runs, then buffer under its message.
          flushOps();
          flushEditRun();
          flushReadRun();
          flushBashRun();
          flushToolRun();
          if (curMsg !== msg) {
            flushMsg();
            curMsg = msg;
          }
          curBlocks.push(block);
        }
      }
      flushOps();
      flushEditRun();
      flushReadRun();
      flushBashRun();
      flushToolRun();
      flushMsg(true);

      // A turn whose opener is foldable-only (e.g. it starts with a glob or
      // bash burst) has an opsGroup as its first live row, and no single row
      // would render the "开始 · 用时" stat — carry the meta on the group
      // explicitly. A thinking / Read opener is a msg row now (2026-09-11, see
      // isFoldableBlock), so either shape has to be handled.
      const liveTurnMeta = turnMeta;
      // 全程卡内（2026-09-11）：支架覆盖回合的全部行——工具、思考与模型的
      // 叙述/最终回复在流式期间一律留在台账体内。旧设计把"最后一个过程行
      // 之后"的文本预设为最终回复、平铺在卡外，等下一个工具落地时再收回卡
      // 内——每个叙述→工具周期都伴随一次行迁移（列表项消失 + DOM 子树重挂载
      // + Markdown 重解析）和一次可见的内容跳动。完成后仍由 turnGroup 分支
      // 做过程/回复切分（回复移到面板下方），那次位移与面板折叠动画重合，
      // 一次性且可预期。
      const liveFollowsAssistant = prevItemIsNonUserTurn();
      for (let k = 0; k < rows.length; k++) {
        const row = rows[k];
        if (k === 0) {
          items.push({
            kind: "liveSpineStart",
            turnMeta: liveTurnMeta,
            ...(liveFollowsAssistant ? { followsAssistant: true } : {}),
          });
        }
        if (row.kind === "ops") {
          items.push({
            kind: "opsGroup",
            blocks: row.blocks,
            leading: row.leading,
            anchorId: row.anchorId,
            liveKey: row.key,
            isStreamingTail: false,
            ...(k === 0 ? { turnMeta: liveTurnMeta } : {}),
            tightTop: true,
          });
        } else if (row.kind === "editRun") {
          items.push({
            kind: "editRun",
            blocks: row.blocks,
            anchorId: row.anchorId,
            liveKey: row.key,
            tightTop: true,
          });
        } else if (row.kind === "readRun") {
          items.push({
            kind: "readRun",
            blocks: row.blocks,
            anchorId: row.anchorId,
            liveKey: row.key,
            tightTop: true,
          });
        } else if (row.kind === "bashRun") {
          items.push({
            kind: "bashRun",
            blocks: row.blocks,
            anchorId: row.anchorId,
            liveKey: row.key,
            tightTop: true,
          });
        } else if (row.kind === "toolRun") {
          items.push({
            kind: "toolRun",
            blocks: row.blocks,
            anchorId: row.anchorId,
            liveKey: row.key,
            tightTop: true,
          });
        } else {
          items.push({
            kind: "single",
            msg: { ...row.msg, blocks: row.blocks },
            liveKey: row.key,
            live: true,
            isStreamingTail: false,
            isTurnTail: false,
            tightTop: true,
          });
        }
        if (k === rows.length - 1) {
          items.push({ kind: "liveSpineEnd" });
        }
      }
      // 流式尾光标由 spine 统一绘制（支架覆盖全部行，tailInsideSegment 恒
      // 为真）；这里不再给任何行打 isStreamingTail——行内 caret 与 spine 的
      // caret 会在正文末尾叠出两枚闪烁光标。
      turnBlocks = [];
      turnMeta = undefined;
      lastTurnMsgIndex = -1;
      hasOpenTurn = false;
      return;
    }

    // Find the index of the LAST real TOOL CALL (excluding meta tools) — the
    // process/reply boundary. Everything at or before it is "process" —
    // including any text the model wove between tool calls ("let me read
    // this first", "tests passed, now…"). Thinking blocks deliberately do
    // NOT anchor the boundary: the model can emit text → think → more text
    // as part of its reply, and anchoring on thinking would fold earlier
    // answer text into the collapsed panel, hiding user-facing output.
    let lastToolIdx = -1;
    for (let j = 0; j < turnBlocks.length; j++) {
      const b = turnBlocks[j].block;
      if (b.kind === "tool_use" && !isMetaToolBlock(b)) {
        lastToolIdx = j;
      }
    }

    let panelBlocks: Block[] = [];
    const textMsgs: ChatMessage[] = [];

    // Completed turn (isStreamingTail false): every real tool is attached by now,
    // so narration text sits before the last tool (inside the panel) and the
    // true final reply after it (outside). Thinking blocks are internal reasoning
    // and belong in the process panel, never lingering below the final answer text.
    const replyByMsg = new Map<ChatMessage, Block[]>();
    for (let j = 0; j < turnBlocks.length; j++) {
      const { block, msg } = turnBlocks[j];
      // Process surface:
      // 1. Thinking blocks are internal cognitive steps that belong in the TurnPanel ledger;
      // 2. Blocks at or before the last real tool call (tools and woven narration text).
      if (block.kind === "thinking" || j <= lastToolIdx) {
        panelBlocks.push(block);
      } else {
        // Reply surface: blocks after the last tool, regrouped by source
        // message so each textMsg renders with its original identity (id, role).
        const arr = replyByMsg.get(msg);
        if (arr) arr.push(block);
        else replyByMsg.set(msg, [block]);
      }
    }
    for (const [msg, blocks] of replyByMsg) {
      textMsgs.push({ ...msg, blocks });
    }

    // Pull approved plan cards out of the PROCESS surface. A plan block almost
    // always sits BEFORE the last tool call in the timeline (plan mode =
    // research tools → EnterPlanMode → ExitPlanMode → execution tools), so the
    // slice above folds it into panelBlocks — hidden behind the collapsed
    // panel. The approved plan card must stay visible: extract it here and
    // re-emit it below the reply, above the modified-files card.
    const panelPlans: Block[] = [];
    if (panelBlocks.some((b) => b.kind === "plan")) {
      panelPlans.push(...panelBlocks.filter((b) => b.kind === "plan"));
      panelBlocks = panelBlocks.filter((b) => b.kind !== "plan");
    }

    // Pull the "本轮修改了 N 个文件" turn-files card out of the PROCESS
    // surface. turn.files is emitted at the very end of the turn (flushFinal)
    // and attached to the current turn's trailing assistant message. When that
    // message ALSO carries the turn's LAST tool_use (pure-tool turns, or a
    // turn whose only text precedes the last edit), the slice above folds the
    // turn-files block into panelBlocks — hiding it behind the collapsed
    // TurnPanel ("开始用时" surface). Rescue it here (mirroring the plan +
    // image rescues below) so the footer extraction picks it up and pins it
    // to the turn's end. Without this, the card would intermittently appear
    // inside the panel instead of at the turn's bottom.
    const panelTurnFiles: Block[] = [];
    if (panelBlocks.some((b) => b.kind === "turn-files")) {
      panelTurnFiles.push(...panelBlocks.filter((b) => b.kind === "turn-files"));
      panelBlocks = panelBlocks.filter((b) => b.kind !== "turn-files");
    }

    // Pull ALL media blocks (screenshots + script-generated videos) out of
    // the PROCESS surface. Media is a user-facing RESULT, not process: these
    // blocks attach right after their tool_use (which sits inside the panel),
    // so the slice above would fold them behind the collapsed TurnPanel and
    // the user would never see them. Extract every image/video (from both
    // panelBlocks and the reply textMsgs, in case one landed after the last
    // tool) in TIMELINE ORDER into one list, re-emitted as a single trailing
    // message — the render layer's groupBlocks merges the consecutive media
    // blocks into one wrap row of uniform tiles with a shared lightbox.
    const panelMedia: Block[] = [];
    const isMediaBlock = (b: Block): b is MediaBlock => b.kind === "image" || b.kind === "video";
    if (panelBlocks.some(isMediaBlock)) {
      panelMedia.push(...panelBlocks.filter(isMediaBlock));
      panelBlocks = panelBlocks.filter((b) => !isMediaBlock(b));
    }
    // Media that landed after the last tool (rare, but possible when a
    // capture/render is the very last action) sits in textMsgs; sweep it out
    // of its host message and into the same trailing list.
    if (textMsgs.some((m) => m.blocks.some(isMediaBlock))) {
      const swept: ChatMessage[] = [];
      for (const m of textMsgs) {
        const media = m.blocks.filter(isMediaBlock);
        if (media.length > 0) {
          panelMedia.push(...media);
          const rest = m.blocks.filter((b) => !isMediaBlock(b));
          if (rest.length > 0) swept.push({ ...m, blocks: rest });
        } else {
          swept.push(m);
        }
      }
      textMsgs.length = 0;
      textMsgs.push(...swept);
    }

    // Per-turn footer cards (plan + turn-files) must ALWAYS render at the very
    // end of the visible reply: the plan card above, the "本轮修改了 N 个文件"
    // card below it. The store attaches them to whatever assistant message was
    // current when their events landed (the array-last one at turn.files, the
    // trailing open-turn message at plan.update), but a turn's reply can span
    // multiple assistant messages, and the textMsgs order follows each
    // message's FIRST reply-block position in the timeline. So if a carrying
    // message also holds earlier reply text, its card would end up above
    // subsequent reply text ("card in the middle").
    //
    // Enforce the invariant at the render boundary: extractFooterBlocks pulls
    // every plan/turn-files block out of its host message; here we re-emit the
    // extracted cards as standalone trailing textMsgs in the order plan → files.
    // (Errors / compact-summary blocks are NOT moved - only plan and turn-files,
    // which are strictly per-turn footers.) The same helper runs in the LIVE
    // branch so the cards' positions are stable across the streaming→completed
    // transition. Runs whenever there is a footer candidate (including a plan
    // card rescued from panelBlocks on a pure-plan turn) so none is dropped.
    // panelTurnFiles (rescued above from the process surface) merges into the
    // files list so the modified-files card always pins to the turn's end too.
    if (textMsgs.length > 0 || panelPlans.length > 0 || panelTurnFiles.length > 0) {
      const { cleaned, plans, files } = extractFooterBlocks(textMsgs);
      const allPlans = [...panelPlans, ...plans];
      const allFiles = [...panelTurnFiles, ...files];
      if (allPlans.length > 0 || allFiles.length > 0) {
        textMsgs.length = 0;
        textMsgs.push(...cleaned);
        // Attach each extracted card to the LAST reply message's identity (so
        // copy/identity semantics stay sane), or synthesize a trailing message
        // if every reply was footer-only. STRIP turnMeta from the trailing
        // message: it's a synthetic split-off carrying only the card, and
        // keeping turnMeta would render a duplicate "开始 · 用时" stat row in
        // pure-text turns (where hideTurnStat is false because there's no panel).
        const tail = cleaned.length > 0 ? cleaned[cleaned.length - 1] : null;
        if (allPlans.length > 0) {
          textMsgs.push(
            tail
              ? { ...tail, id: `plan_tail_${tail.id}`, turnMeta: undefined, blocks: allPlans }
              : {
                  id: `plan_tail_${turnMeta?.startedAt ?? Date.now()}`,
                  sessionId: "",
                  role: "assistant",
                  blocks: allPlans,
                  createdAt: Date.now(),
                },
          );
        }
        if (allFiles.length > 0) {
          textMsgs.push(
            tail
              ? { ...tail, id: `files_tail_${tail.id}`, turnMeta: undefined, blocks: allFiles }
              : {
                  id: `files_tail_${turnMeta?.startedAt ?? Date.now()}`,
                  sessionId: "",
                  role: "assistant",
                  blocks: allFiles,
                  createdAt: Date.now(),
                },
          );
        }
      }
    }

    // Re-emit the turn's media (screenshots + videos, timeline order) as ONE
    // trailing message — the render layer's groupBlocks merges the consecutive
    // media blocks into a single wrap row of uniform tiles with a shared
    // lightbox. Appended AFTER the footer cards so the visible order is:
    // reply text → plan/files cards → media. A media-only turn (no reply
    // text) still gets its row via the synthesized carrier.
    if (panelMedia.length > 0) {
      const tail = textMsgs.length > 0 ? textMsgs[textMsgs.length - 1] : null;
      textMsgs.push(
        tail
          ? { ...tail, id: `media_tail_${tail.id}`, turnMeta: undefined, blocks: panelMedia }
          : {
              id: `media_tail_${turnMeta?.startedAt ?? Date.now()}`,
              sessionId: "",
              role: "assistant",
              blocks: panelMedia,
              createdAt: Date.now(),
            },
      );
    }

    items.push({
      kind: "turnGroup",
      panelBlocks,
      textMsgs,
      turnMeta,
      isStreamingTail,
      isTurnTail,
      ...(prevItemIsNonUserTurn() ? { followsAssistant: true } : {}),
    });
    turnBlocks = [];
    turnMeta = undefined;
    lastTurnMsgIndex = -1;
    hasOpenTurn = false;
  };

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];

    if (m.role === "user") {
      // A user prompt ends any open turn and emits as its own single item.
      flush();
      const isTurnLead = i > 0 && messages[i - 1].role === "assistant";
      items.push({ kind: "single", msg: m, isStreamingTail: false, isTurnTail: false, isTurnLead });
      continue;
    }

    if (m.role === "system") {
      // System notices & context dividers break any open turn and render standalone.
      flush();
      items.push({ kind: "single", msg: m, isStreamingTail: false, isTurnTail: false });
      continue;
    }

    // Assistant message. A turn-opener is the FIRST assistant message of a
    // turn — the only one that carries a turnMeta (the store stamps it at
    // turn creation, both for live turns and completed ones). Its presence
    // alone marks a new turn boundary; we don't check endedAt because a
    // completed (historical) turn's opener also has endedAt set, and it must
    // still group its turn's messages into one panel. Flush any open turn
    // first.
    const isOpener = !!m.turnMeta;
    if (isOpener && !hasOpenTurn) {
      hasOpenTurn = true;
      turnMeta = m.turnMeta;
    } else if (isOpener && hasOpenTurn && m.turnMeta) {
      if (turnMeta?.endedAt !== undefined) {
        // The prior turn already completed (e.g. consecutive Bot wakeup replies
        // with no user message in between). Flush it so this reply starts a
        // fresh, clearly separated turn instead of merging onto the old one.
        flush();
        hasOpenTurn = true;
        turnMeta = m.turnMeta;
      } else {
        // Merge duplicate turnMeta within the same still-open turn (no user
        // prompt in between) so one turn never splits into multiple task headers.
        turnMeta = {
          startedAt: Math.min(turnMeta?.startedAt ?? m.turnMeta.startedAt, m.turnMeta.startedAt),
          model: turnMeta?.model ?? m.turnMeta.model,
          ...(turnMeta?.replyTo ?? m.turnMeta.replyTo
            ? { replyTo: turnMeta?.replyTo ?? m.turnMeta.replyTo }
            : {}),
          endedAt:
            turnMeta?.endedAt !== undefined && m.turnMeta.endedAt !== undefined
              ? Math.max(turnMeta.endedAt, m.turnMeta.endedAt)
              : (m.turnMeta.endedAt ?? turnMeta?.endedAt),
        };
      }
    }

    if (hasOpenTurn) {
      lastTurnMsgIndex = i;
      // Collect the full block timeline (procedural + display), preserving
      // order and source message. The process/reply split happens at flush.
      for (const b of m.blocks) {
        turnBlocks.push({ block: b, msg: m });
      }
    } else {
      // Assistant message with no open turn (e.g. legacy / orphaned data
      // without turnMeta). Render as a standalone single item so it isn't
      // lost — its own MessageBlocks will still fold any procedural run. Apply
      // the same footer-card extraction as the other branches for consistency:
      // a plan / turn-files card sitting on such a message would otherwise
      // render inline. The cards are re-emitted as trailing singles right after
      // this message, plan before turn-files.
      const isStreamingTail = isRunning && i === messages.length - 1;
      const isTurnTail = isCompletedTurnTail(messages, i, isRunning);
      const { cleaned, plans, files } = extractFooterBlocks([m]);
      for (const msg of cleaned) {
        items.push({ kind: "single", msg, isStreamingTail, isTurnTail });
      }
      const emitFooter = (prefix: string, blocks: Block[]) => {
        for (let k = 0; k < blocks.length; k++) {
          items.push({
            kind: "single",
            msg: {
              id: `${prefix}_${m.id}_${k}`,
              sessionId: m.sessionId,
              role: "assistant",
              blocks: [blocks[k]!],
              createdAt: m.createdAt,
            },
            isStreamingTail: false,
            isTurnTail: false,
          });
        }
      };
      emitFooter("plan_tail", plans);
      emitFooter("files_tail", files);
    }
  }
  flush();

  // Synthesize a pendingTurn row when a turn is in flight and the current turn
  // (after the last user prompt or previous completed turn) has no assistant
  // output yet. Checking for an open opener or a row created during this turn
  // guarantees Bot worker-completion wakeups show a fresh pendingTurn below
  // the prior completed turn instead of being suppressed by it.
  if (isRunning && runningTurnStartedAt != null) {
    let hasAssistantInCurrentTurn = false;
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m.role === "user") break;
      if (m.role === "assistant") {
        if ((m.turnMeta && m.turnMeta.endedAt === undefined) || m.createdAt >= runningTurnStartedAt) {
          hasAssistantInCurrentTurn = true;
          break;
        }
        if (m.turnMeta && m.turnMeta.endedAt !== undefined) break;
      }
    }
    if (!hasAssistantInCurrentTurn) {
      items.push({
        kind: "pendingTurn",
        // The model anchor is stamped at send time, so the very first frame
        // after sending already shows which model is about to answer.
        turnMeta: {
          startedAt: runningTurnStartedAt,
          model: runningTurnModel,
          ...(runningTurnReplyTo && runningTurnReplyTo.length > 0
            ? { replyTo: runningTurnReplyTo }
            : {}),
        },
        ...(prevItemIsNonUserTurn() ? { followsAssistant: true } : {}),
      });
    }
  }

  // Scheme B visual rail pass: link each contiguous run of `bot-worker` system
  // rows (plus any immediately following orphaned assistant reply rows without
  // their own `turnMeta`) along one continuous 1.5px left guide line. Purely
  // visual — does not change turn grouping, keys, or non-Bot sessions.
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (
      it.kind !== "single" ||
      it.msg.role !== "system" ||
      it.msg.blocks.length !== 1 ||
      it.msg.blocks[0]?.kind !== "bot-worker"
    ) {
      continue;
    }
    let runEnd = i;
    it.workerRail = "worker";
    it.workerRailStart = true;

    // Absorb consecutive bot-worker rows.
    let j = i + 1;
    while (j < items.length) {
      const next = items[j];
      if (
        next.kind === "single" &&
        next.msg.role === "system" &&
        next.msg.blocks.length === 1 &&
        next.msg.blocks[0]?.kind === "bot-worker"
      ) {
        next.workerRail = "worker";
        runEnd = j;
        j++;
        continue;
      }
      break;
    }

    // Absorb immediately following orphaned assistant reply rows (no turnMeta)
    // so "思考步骤 → Worker → 正式回复" stays connected with zero ~22px gap.
    while (j < items.length) {
      const next = items[j];
      if (
        next.kind === "single" &&
        !next.liveSpine &&
        next.msg.role === "assistant" &&
        !next.msg.turnMeta
      ) {
        next.workerRail = "reply";
        next.tightTop = true;
        runEnd = j;
        j++;
        continue;
      }
      break;
    }

    const tail = items[runEnd];
    if (tail && tail.kind === "single") {
      tail.workerRailEnd = true;
    }
    i = runEnd;
  }

  return items;
}

/** Cache shape for historical settled turn items during streaming. */
interface SettledPrefixCache {
  msgs: ChatMessage[];
  settledCount: number;
  items: RenderItem[];
}

/** Attachment record shape handed to the store's sendPrompt — shared by the
 *  send and enqueue paths so both assemble identical payloads. */
type SendAttachment = PromptAttachment;

/** Stream-facing attachment records from the composer tags. Element tags fold
 *  into "paste" for display purposes (they're inline content blocks, same as
 *  a paste); session tags keep their structured reference metadata so main
 *  assembles `<referenced_sessions>` and the stream renders a jumpable card. */
function composeSendAttachments(tags: ReadonlyArray<ContentTag>): SendAttachment[] {
  return tags.map((t) => {
    if (t.kind === "session" && t.sessionMeta) {
      return {
        preview: t.preview,
        content: t.sessionMeta.title,
        attachmentKind: "session" as const,
        referencedSessionId: t.sessionMeta.sessionId,
        referencedProviderId: t.sessionMeta.providerId,
        ...(t.sessionMeta.untilMessageId ? { untilMessageId: t.sessionMeta.untilMessageId } : {}),
      };
    }
    if (t.kind === "pluginMention" && t.pluginMentionMeta) {
      return {
        preview: t.preview,
        content: t.content,
        attachmentKind: "pluginMention" as const,
        pluginMention: t.pluginMentionMeta,
      };
    }
    if (t.kind === "webhookNotify") {
      return {
        preview: t.preview,
        content: t.content,
        attachmentKind: "webhookNotify" as const,
        ...(t.webhookNotifyMeta?.channelId
          ? { webhookNotifyChannelId: t.webhookNotifyMeta.channelId }
          : {}),
        ...(t.webhookNotifyMeta?.channelName
          ? { webhookNotifyChannelName: t.webhookNotifyMeta.channelName }
          : {}),
      };
    }
    if (t.kind === "project" && t.projectMeta) {
      return {
        preview: t.preview,
        content: t.content,
        attachmentKind: "project" as const,
        referencedProjectId: t.projectMeta.projectId,
        referencedProjectName: t.projectMeta.name,
      };
    }
    if (t.kind === "bot" && t.botMeta) {
      return {
        preview: t.preview,
        content: t.content,
        attachmentKind: "bot" as const,
        referencedBotId: t.botMeta.botId,
        referencedBotName: t.botMeta.name,
        ...(t.botMeta.slug ? { referencedBotSlug: t.botMeta.slug } : {}),
      };
    }
    return {
      preview: t.preview,
      content: t.content,
      attachmentKind: t.kind === "file" ? ("file" as const) : ("paste" as const),
      filePath: t.filePath,
    };
  });
}

/** Rewrite leading `/schedule`, `/browser`, or `/plugin` built-in command
 *  prefixes into explicit instructions for the model while keeping
 *  `displayText` as the user's original `/command ...` text (rendered as an
 *  inline command pill in the stream). */
function formatBuiltInSlashSend(
  text: string,
  prompt: string,
  hasAttachments: boolean,
): { prompt: string; displayText: string | undefined } {
  if (/^\/schedule\b/i.test(text)) {
    const body = prompt.replace(/^\/schedule\s*/i, "");
    return {
      prompt: `请为我创建或调整以下定时任务（/schedule）：\n${body}`,
      displayText: text,
    };
  }
  if (/^\/browser\b/i.test(text)) {
    const body = prompt.replace(/^\/browser\s*/i, "");
    return {
      prompt: body
        ? `请使用应用内浏览器（/browser）完成以下操作：\n${body}`
        : "请使用应用内浏览器（/browser）协助我查看或操作网页，如果未提供网址或需求，请先询问我目标 URL 和具体需求。",
      displayText: text,
    };
  }
  if (/^\/plugin\b/i.test(text)) {
    const body = prompt.replace(/^\/plugin\s*/i, "");
    return {
      prompt: buildPluginAuthorPrompt(body),
      displayText: text,
    };
  }
  return {
    prompt,
    displayText: hasAttachments ? text : undefined,
  };
}

// Memoized so that in tabs mode (where every open tab's ChatPane is mounted
// simultaneously and backgrounded via CSS), switching tabs only re-renders
// the two panes whose `isActive` actually flipped — the N-2 backgrounded
// panes are skipped entirely. All props are primitives / stable callbacks,
// so a shallow equality check is sufficient. Single mode uses a
// `key` to force remounts, which takes precedence over memo (no conflict).
/** How the composer's option chips (Model / Effort / Permission / ContextRing)
 *  are displayed: "auto" measures the row and folds into the single-icon
 *  toggle only when they don't fit (center-pane behavior); "collapsed" keeps
 *  them permanently folded behind the toggle icon (the side-chat panel, where
 *  the pane is narrow at every default width). */
export type ComposerChipsMode = "auto" | "collapsed" | "mobile";

export const ChatPane = memo(
  function ChatPane({
    sessionId,
    isActive = true,
    chipsMode = "auto",
    hideComposer = false,
    unloadComposer = false,
    composerPortalTarget = null,
    targetMessageId = null,
  }: {
    sessionId: string | null;
    /** Whether this pane is the foreground tab. Multi-mount layouts pass false
     *  for backgrounded panes so one-shot effects (initial scroll-to-bottom)
     *  defer until the pane is actually shown. Defaults to true for the
     *  single-pane legacy path. */
    isActive?: boolean;
    /** Chip-row display mode — see {@link ComposerChipsMode}. */
    chipsMode?: ComposerChipsMode;
    /** View-only host (right-panel scheduled-task pane): hides the composer
     *  card and its top chips row while keeping the in-flow approval /
     *  question / plan prompts — those are decisions, not free input, and an
     *  unattended task may legitimately wait on them. */
    hideComposer?: boolean;
    /** Memory trim for background split panes: with hideComposer, don't
     *  mount the Tiptap editor at all (the hidden card keeps its shell).
     *  Drafts live in composerDraftBySession (write-through), so refocusing
     *  restores text/tags on the remount the portal-target flip causes
     *  anyway. Only meaningful together with hideComposer. */
    unloadComposer?: boolean;
    /** Split-view bottom strip: when provided (the focused pane only), the
     *  whole composer column — pending prompts, chips row, input card and
     *  its anchored pickers — renders through a portal into this element so
     *  the ONE shared input box spans the full width under the grid. Draft
     *  state survives the pane switches: composerDraftBySession restores
     *  text/html/tags on the remount that a portal-target change causes. */
    composerPortalTarget?: HTMLElement | null;
    /** Target message ID to scroll and align to on mount or change. */
    targetMessageId?: string | null;
  }) {
    // `sessionId` is the prop — store lookups go through it directly, not
    // through `activeSessionId`. The store still tracks `activeSessionId`
    // for global single-slot concerns (model / effort / permissionMode
    // config) and those are kept in sync by the caller (the CenterPane
    // router in App.tsx). Sends pass this sessionId explicitly, so a pane
    // never fires into another session (e.g. the side chat running beside
    // its parent). `null` means "no session open" — we render the
    // empty-state placeholder and skip all the per-session store reads.
    if (sessionId === null) {
      return <EmptyCenterPane />;
    }
    return (
      <ChatPaneForSession
        sessionId={sessionId}
        isActive={isActive}
        chipsMode={chipsMode}
        hideComposer={hideComposer}
        unloadComposer={unloadComposer}
        composerPortalTarget={composerPortalTarget}
        targetMessageId={targetMessageId}
      />
    );
  },
  (prev, next) =>
    prev.sessionId === next.sessionId &&
    prev.isActive === next.isActive &&
    prev.chipsMode === next.chipsMode &&
    prev.hideComposer === next.hideComposer &&
    prev.unloadComposer === next.unloadComposer &&
    prev.composerPortalTarget === next.composerPortalTarget &&
    prev.targetMessageId === next.targetMessageId,
);

/** Empty-state shown when there's no active session to render (no tabs
 *  open, or the project has no sessions yet). Kept inline so the
 *  CenterPane router can mount a single component without us threading
 *  separate "empty" / "with-session" branches. */
function EmptyCenterPane() {
  const { t } = useI18n();
  const claudeInstalled = useSessionStore((s) => s.claudeInstalled);
  const setSettingsOpen = useSessionStore((s) => s.setSettingsOpen);
  return (
    <div className="flex h-full items-center justify-center">
      <div className="max-w-md text-center">
        {claudeInstalled === false ? (
          <div className="space-y-3">
            <div className="flex items-center justify-center gap-1.5 text-base font-semibold text-warning">
              <IconAlertTriangle size={18} />
              <span>{t("chat.cliNotFound")}</span>
            </div>
            <p className="text-sm text-content-muted">
              {t("chat.cliInstallPrefix")}
              <code className="rounded bg-surface-muted px-1 text-content">npm i -g @anthropic-ai/claude-code</code>
              {t("chat.cliInstallSuffix")}
            </p>
            <button
              onClick={() => setSettingsOpen(true)}
              className={cn(
                "inline-flex items-center gap-1 rounded bg-accent px-3 py-1.5 text-sm font-medium text-surface",
                "hover:brightness-110",
              )}
            >
              <IconSettings size={14} />
              {t("chat.cliConfigure")}
              <IconArrowRight size={14} />
            </button>
          </div>
        ) : (
          <p className="text-base font-medium text-content">{t("chat.emptyHint")}</p>
        )}
      </div>
    </div>
  );
}

/** Placeholder shimmer shown while a newly-opened session's first page of
 *  persisted messages is still loading. Mimics the rhythm of a real thread
 *  (user bubble → assistant paragraph → compact tool row) so the layout
 *  doesn't jump when actual content replaces it. */
function HistorySkeleton() {
  return (
    <div className="animate-pulse space-y-8" aria-hidden>
      {/* User message bubble (right-aligned, accent-tinted) */}
      <div className="flex justify-end">
        <div className="w-2/5 space-y-2 rounded-lg bg-surface-muted p-3">
          <div className="h-3 w-full rounded bg-surface-muted" />
          <div className="h-3 w-3/5 rounded bg-surface-muted" />
        </div>
      </div>
      {/* Assistant reply (left, plain paragraphs) */}
      <div className="space-y-2.5">
        <div className="h-3 w-full rounded bg-surface-muted" />
        <div className="h-3 w-11/12 rounded bg-surface-muted" />
        <div className="h-3 w-4/6 rounded bg-surface-muted" />
      </div>
      {/* Compact tool-call row */}
      <div className="flex items-center gap-2">
        <div className="h-5 w-40 rounded bg-surface-muted" />
        <div className="h-3 w-24 rounded bg-surface-muted/70" />
      </div>
      {/* Another assistant paragraph */}
      <div className="space-y-2.5">
        <div className="h-3 w-5/6 rounded bg-surface-muted" />
        <div className="h-3 w-2/5 rounded bg-surface-muted" />
      </div>
    </div>
  );
}

/** The actual per-session chat pane. Extracted into its own function so
 *  the prop-typed parent (ChatPane) can short-circuit on `sessionId ===
 *  null` without forcing every selector to handle the empty case. */
/** Amber hint rendered beside the streaming spinner while the session's
 *  model channel (the OpenAI bridge) retries a transport failure (connect
 *  timeout / reset / refused). The full cause — e.g. undici's connect-timeout
 *  detail with every attempted address — goes into the title tooltip; the
 *  visible line stays short so it fits the spinner row. */
function UpstreamRetryHint({
  issue,
}: {
  issue: { cause: string; attempt: number; attempts: number };
}) {
  const { t } = useI18n();
  return (
    <span className="flex min-w-0 items-center gap-1 text-warning" title={issue.cause}>
      <IconAlertTriangle size={12} className="shrink-0" />
      <span className="truncate">
        {t("chatStream.upstreamRetry", { attempt: issue.attempt, attempts: issue.attempts })}
      </span>
    </span>
  );
}

/** Renders children in place — or through a React portal into `target` when
 *  provided. Split-view bottom strip: the focused pane's whole composer
 *  column (pending prompts + chips row + input card + anchored pickers)
 *  relocates below the grid so the ONE shared input box spans the full
 *  width. A portal-target change remounts the subtree; the composer draft
 *  survives via composerDraftBySession's restore effect (text/html/tags —
 *  Tiptap undo history and open picker state do not). */
function ComposerPortal({ target, children }: { target: HTMLElement | null; children: ReactNode }) {
  if (target) return createPortal(children, target);
  return <>{children}</>;
}

function ChatPaneForSession({
  sessionId,
  isActive,
  chipsMode = "auto",
  hideComposer = false,
  unloadComposer = false,
  composerPortalTarget = null,
  targetMessageId = null,
}: {
  sessionId: string;
  isActive: boolean;
  chipsMode?: ComposerChipsMode;
  hideComposer?: boolean;
  unloadComposer?: boolean;
  composerPortalTarget?: HTMLElement | null;
  targetMessageId?: string | null;
}) {
  const { t, locale } = useI18n();
  // Compactness tier of the composer's mini pill (see useComposerRowFit,
  // prototypes/composer-redesign.html 方案 B · single-pill revision):
  //   0 — pill expanded (segment labels + ring % visible)
  //   1 — pill compact (labels collapse to icons + level bars + color dot;
  //       the attach + and the context ring themselves NEVER fold away)
  // The pill is the only inline presentation at every width; collapsed
  // hosts (`chipsMode="collapsed"`, i.e. the side-chat panel / phone shell)
  // skip measuring and render the single-icon toggle instead.
  const {
    rowRef: composerActionRowRef,
    cardRef: composerCardRef,
    tier: composerTier,
    hideEffort: composerHideEffort,
  } = useComposerRowFit(chipsMode === "collapsed" || chipsMode === "mobile");

  // Freeze high-frequency stream subscriptions while this pane is hidden
  // (CSS `display: none` background tab). Selectors keep returning the last
  // active snapshot so hidden outputting tabs incur zero React / LegendList /
  // Markdown / ProcessViewport work, and catch up in one render on activate.
  const frozenMessagesRef = useRef<ChatMessage[]>(EMPTY_MESSAGES);
  const frozenIsRunningRef = useRef(false);
  const frozenHasRunningSubagentsRef = useRef(false);
  const frozenRunningStartedAtRef = useRef<number | undefined>(undefined);
  const frozenRunningModelRef = useRef<string | undefined>(undefined);
  const frozenTodosRef = useRef<TodoItem[]>(EMPTY_TODOS);
  const frozenSubagentsRef = useRef<SubagentSnapshot[]>(EMPTY_SUBAGENTS);
  const frozenBashTasksRef = useRef<typeof EMPTY_BASH_TASKS>(EMPTY_BASH_TASKS);
  const frozenServicesRef = useRef<typeof EMPTY_SERVICES>(EMPTY_SERVICES);
  const frozenLiveBeforeRef = useRef<Record<string, string>>(EMPTY_LIVE_BEFORE);
  const frozenUpstreamIssueRef = useRef<ReturnType<typeof useSessionStore.getState>["upstreamIssueBySession"][string]>(undefined);
  const frozenSessionRef = useRef<string>(sessionId);
  if (frozenSessionRef.current !== sessionId) {
    frozenSessionRef.current = sessionId;
    frozenMessagesRef.current = EMPTY_MESSAGES;
    frozenIsRunningRef.current = false;
    frozenHasRunningSubagentsRef.current = false;
    frozenRunningStartedAtRef.current = undefined;
    frozenRunningModelRef.current = undefined;
    frozenTodosRef.current = EMPTY_TODOS;
    frozenSubagentsRef.current = EMPTY_SUBAGENTS;
    frozenBashTasksRef.current = EMPTY_BASH_TASKS;
    frozenServicesRef.current = EMPTY_SERVICES;
    frozenLiveBeforeRef.current = EMPTY_LIVE_BEFORE;
    frozenUpstreamIssueRef.current = undefined;
  }

  const messages = useSessionStore((s) =>
    isActive ? (s.messagesBySession[sessionId] ?? EMPTY_MESSAGES) : frozenMessagesRef.current,
  );
  const schedHintVisible = useSessionStore((s) => !!s.schedHintVisibleBySession[sessionId]);
  // Single session lookup shared by all session-derived fields below (provider,
  // project, automation flag, model fallback) so mounted tabs don't run 6+
  // full scans over sessionsByProject on every 60 Hz store flush.
  const resolvedSession = useSessionStore((s) => {
    const main = s.getSessionById(sessionId);
    if (main) return main;
    for (const list of Object.values(s.sideChatsByParent)) {
      const found = list.find((x) => x.id === sessionId);
      if (found) return found;
    }
    return undefined;
  });
  const currentSession = resolvedSession?.kind === "side" ? undefined : resolvedSession;
  const automationForSession = useSessionStore((s) =>
    s.automations.find((a) => a.taskSessionId === sessionId),
  );
  const isAutomationSession =
    Boolean(automationForSession) ||
    resolvedSession?.kind === "automation" ||
    resolvedSession?.automationId != null;
  const botsLoaded = useBotStore((s) => s.loaded);
  const fallbackBotSession = useBotStore((s) => {
    if (resolvedSession) return undefined;
    for (const list of Object.values(s.sessionsByBot)) {
      const hit = list.find((x) => x.id === sessionId);
      if (hit) return hit;
    }
    return undefined;
  });
  const effectiveBotSession = resolvedSession ?? fallbackBotSession;
  const activeBotContact = useBotStore((s) => {
    if (
      effectiveBotSession?.kind === "bot" &&
      effectiveBotSession.botId &&
      effectiveBotSession.botRole !== "init"
    ) {
      return s.bots.find((b) => b.id === effectiveBotSession.botId) ?? null;
    }
    // Cold-start fallback: match directly by homeSessionId before session
    // metadata hydration lands so Bot UI & @project picker work on frame 0.
    if (!effectiveBotSession) {
      return s.bots.find((b) => b.homeSessionId === sessionId) ?? null;
    }
    return null;
  });
  const isBotContact =
    (effectiveBotSession?.kind === "bot" &&
      Boolean(effectiveBotSession.botId) &&
      effectiveBotSession.botRole !== "init") ||
    Boolean(activeBotContact);
  const isBotInitSession =
    effectiveBotSession?.botRole === "init" && Boolean(effectiveBotSession.botId);
  const isBotWorkerSession =
    (effectiveBotSession?.kind === "bot-worker" || effectiveBotSession?.botRole === "init") &&
    Boolean(effectiveBotSession.botId);
  // One-shot SOUL init sessions are read-only inspection views. Bot-dispatched
  // worker sessions keep the bottom composer visible so users can also send
  // follow-up instructions directly inside the worker thread.
  const effectiveHideComposer = hideComposer || isBotInitSession;
  // Ensure the Bot roster is loaded even if the sidebar wasn't mounted yet
  // (e.g. collapsed left bar on a restored Bot tab).
  useEffect(() => {
    if (!botsLoaded && (effectiveBotSession?.kind === "bot" || effectiveBotSession?.kind === "bot-worker")) {
      void useBotStore.getState().loadBots();
    }
  }, [botsLoaded, effectiveBotSession?.kind]);
  const botAvatarColor = activeBotContact?.avatar.color;
  const botAvatarIcon = activeBotContact?.avatar.icon;
  const botAvatarImageUrl = activeBotContact?.avatar.imageUrl ?? undefined;
  const botAvatarName = activeBotContact?.name;
  const botReplyAvatar = useMemo(() => {
    if (!botAvatarColor || !botAvatarIcon) return undefined;
    return (
      <span title={botAvatarName} aria-hidden className="inline-flex shrink-0">
        <BotAvatarView
          avatar={{
            icon: botAvatarIcon,
            color: botAvatarColor,
            imageUrl: botAvatarImageUrl,
          }}
          name={botAvatarName ?? ""}
          size={20}
          radius={6}
        />
      </span>
    );
  }, [botAvatarColor, botAvatarIcon, botAvatarImageUrl, botAvatarName]);
  const sessionModel = useSessionStore((s) => {
    const running = s.runningTurnModelBySession[sessionId];
    if (running && running !== "default") return running;
    if (
      resolvedSession?.model &&
      resolvedSession.model !== "default" &&
      resolvedSession.model !== CLAUDE_CLI_DEFAULT_MODEL
    ) {
      return resolvedSession.model;
    }
    if (
      automationForSession?.model &&
      automationForSession.model !== "default" &&
      automationForSession.model !== CLAUDE_CLI_DEFAULT_MODEL
    ) {
      return automationForSession.model;
    }
    const customId = resolvedSession?.customModelId ?? automationForSession?.customModelId;
    if (customId === CLAUDE_CLI_CONFIG_ID) {
      return s.claudeCliConfig?.models.find(
        (item) => item.id.trim() && item.id !== CLAUDE_CLI_DEFAULT_MODEL,
      )?.id;
    }
    if (customId) {
      const cfg = s.customModels.find((c) => c.id === customId);
      const m = cfg?.models.find((item) => item.id.trim())?.id;
      if (m) return m;
    }
    const raw = running ?? resolvedSession?.model ?? automationForSession?.model;
    return raw === CLAUDE_CLI_DEFAULT_MODEL ? undefined : raw ?? undefined;
  });
  // Older-message pagination state for this session.
  const hasMoreMessages = useSessionStore((s) => !!s.hasMoreMessagesBySession[sessionId]);
  const loadingOlder = useSessionStore((s) => !!s.loadingOlderBySession[sessionId]);
  const loadOlderMessages = useSessionStore((s) => s.loadOlderMessages);
  // Per-thread "is running" — only true when THIS thread has a turn in flight.
  // A different thread's running turn must not lock the composer here.
  const isRunning = useSessionStore((s) =>
    isActive ? !!s.runningBySession[sessionId] : frozenIsRunningRef.current,
  );
  // Backgrounded subagents may still be running after the parent turn's
  // stream closes (their lifecycle is independent). While any is running we
  // keep the composer locked so the user can't start a competing prompt —
  // the stop button stays available to interrupt.
  const hasRunningSubagents = useSessionStore((s) =>
    isActive
      ? (s.subagentsBySession[sessionId] ?? EMPTY_SUBAGENTS).some((a) => a.status === "running")
      : frozenHasRunningSubagentsRef.current,
  );
  const sessionBusy = isRunning || hasRunningSubagents;
  // Imperative handle to the composer-top activity cluster: the in-stream
  // background bar's rows open the console on the matching node via this.
  const activityClusterHandle = useRef<ActivityClusterHandle | null>(null);
  // Latest-value mirror for callbacks that must read busyness without
  // re-creating on every flip (the turn-end focus settle timer reads this).
  const sessionBusyRef = useRef(sessionBusy);
  useEffect(() => {
    sessionBusyRef.current = sessionBusy;
  }, [sessionBusy]);
  const orchBlocking = false;
  const visualBusy = sessionBusy;
  // Live upstream-transport retry (the OpenAI bridge retrying a connect
  // timeout / reset — UpstreamIssueEvent). Only meaningful while a turn is
  // streaming: rendered beside the streaming spinner so a 10s+ stall reads
  // as "网络在重试" instead of an unexplained hang. Stable reference — the
  // stored object only changes when a new retry lands.
  const upstreamIssue = useSessionStore((s) =>
    isActive
      ? (s.runningBySession[sessionId] ? s.upstreamIssueBySession[sessionId] : undefined)
      : frozenUpstreamIssueRef.current,
  );
  // Send-time anchor for the synthesized pendingTurn row (see
  // groupMessagesForRender). Subscribed so the row appears the instant
  // sendPrompt stamps it, before any assistant token arrives. Returns
  // undefined when idle - a stable primitive, no referential churn.
  const runningTurnStartedAt = useSessionStore((s) =>
    isActive ? s.runningTurnStartedAt[sessionId] : frozenRunningStartedAtRef.current,
  );
  // Merge consecutive purely-procedural assistant messages (thinking + tool
  // only, no text) into single render clusters so a multi-step turn reads
  // as one compact "思考 + N 个操作" card instead of N stacked cards.
  const runningTurnModel = useSessionStore((s) =>
    isActive ? s.runningTurnModelBySession[sessionId] : frozenRunningModelRef.current,
  );
  const runningTurnReplyTo = useSessionStore((s) =>
    s.runningTurnReplyToBySession[sessionId],
  );
  const prefixCacheRef = useRef<SettledPrefixCache | null>(null);
  const renderItems = useMemo(() => {
    if (messages.length === 0) {
      prefixCacheRef.current = null;
      return groupMessagesForRender(
        messages,
        isRunning,
        runningTurnStartedAt,
        runningTurnModel,
        runningTurnReplyTo,
      );
    }

    // 在流式输出期间，如果存在活跃的尾部回合（从最后一个 user 提问之后开始），
    // 我们可以复用前面所有已经结束的历史回合（settledCount 条消息），
    // 避免每次 delta 到达都全量重算 O(N) 的历史回合分组与计划/媒体卡抽取。
    if (isRunning) {
      let lastUserIdx = -1;
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === "user") {
          lastUserIdx = i;
          break;
        }
      }

      if (lastUserIdx >= 0) {
        const settledCount = lastUserIdx + 1;
        const cache = prefixCacheRef.current;
        let settledItems: RenderItem[];

        if (
          cache &&
          cache.settledCount === settledCount &&
          cache.msgs.every((m, idx) => m === messages[idx])
        ) {
          settledItems = cache.items;
        } else {
          const settledSlice = messages.slice(0, settledCount);
          settledItems = groupMessagesForRender(settledSlice, false);
          prefixCacheRef.current = {
            settledCount,
            msgs: settledSlice,
            items: settledItems,
          };
        }

        const tailMessages = messages.slice(settledCount);
        const tailItems = groupMessagesForRender(
          tailMessages,
          isRunning,
          runningTurnStartedAt,
          runningTurnModel,
          runningTurnReplyTo,
        );
        return [...settledItems, ...tailItems];
      }
    }

    const items = groupMessagesForRender(
      messages,
      isRunning,
      runningTurnStartedAt,
      runningTurnModel,
      runningTurnReplyTo,
    );
    let lastUserIdx = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === "user") {
        lastUserIdx = i;
        break;
      }
    }
    if (lastUserIdx >= 0 && lastUserIdx + 1 === messages.length) {
      prefixCacheRef.current = {
        settledCount: messages.length,
        msgs: messages.slice(),
        items,
      };
    } else {
      prefixCacheRef.current = null;
    }
    return items;
  }, [messages, isRunning, runningTurnStartedAt, runningTurnModel, runningTurnReplyTo]);

  // ── Bot origin-link & Jump-Back stack (Scheme A) ──
  const botTaskGraph = useMemo(
    () => (isBotContact ? buildBotTaskGraph(messages) : EMPTY_BOT_TASK_GRAPH),
    [isBotContact, messages],
  );
  const [jumpBackStack, setJumpBackStack] = useState<
    Array<{ scrollTop: number; messageId?: string; label: string }>
  >([]);

  useEffect(() => {
    setJumpBackStack([]);
  }, [sessionId]);
  const sendPrompt = useSessionStore((s) => s.sendPrompt);
  const openSideChatPanel = useSessionStore((s) => s.openSideChatPanel);
  const interrupt = useSessionStore((s) => s.interrupt);
  const inlineFileMention = useSessionStore((s) => s.inlineFileMention);
  const editAndResendMessage = useSessionStore((s) => s.editAndResendMessage);
  const claudeInstalled = useSessionStore((s) => s.claudeInstalled);
  const setSettingsOpen = useSessionStore((s) => s.setSettingsOpen);
  // Tasks capsule + usage (both keyed by this sessionId).
  const todos = useSessionStore((s) =>
    isActive ? (s.todosBySession[sessionId] ?? EMPTY_TODOS) : frozenTodosRef.current,
  );
  // Subagent roster for this session.
  const subagents: SubagentSnapshot[] = useSessionStore((s) =>
    isActive ? (s.subagentsBySession[sessionId] ?? EMPTY_SUBAGENTS) : frozenSubagentsRef.current,
  );
  // Plan view: clicking a plan card/title calls openPlanDrawer, which stores
  // the plan text in planDrawerPlanBySession. CenterPane reads that and shows
  // the PlanViewer in the editor column (not a drawer here). Closing is
  // handled by the PlanViewer's close button in CenterPane.
  const openPlanDrawer = useSessionStore((s) => s.openPlanDrawer);
  const retractMessage = useSessionStore((s) => s.retractMessage);
  // This session's per-turn usage history (token counts + model), used by the
  // running-ledger receipt. Hydrated from the session row; a turn's record only
  // lands at turn END (the turn-end snapshot), so the receipt renders without
  // the token figure until then.
  const usageHistory = useSessionStore(
    (s) => s.usageHistoryBySession[sessionId] ?? EMPTY_USAGE,
  );
  // Live generation rate (estimated tokens/s) for the composer chips row's
  // right end. Rides the same flush cadence as the streamed content (written
  // by flushDeltas), so subscribing here adds no extra render pressure; the
  // chip hides it unless fresh deltas are flowing.
  const streamRate: StreamRateSnapshot | null = useSessionStore((s) =>
    isActive ? (s.streamRateBySession[sessionId] ?? null) : null,
  );
  // Provider of this session — decides whether the records' token counters are
  // per-turn (Claude/Codex) or session-cumulative (Pi). See turnTokens.ts.
  const sessionProviderId = resolvedSession?.providerId ?? null;
  // Conversation-level revision (edit/retract ANY sent user message with
  // provider-side transcript surgery) — capability-gated per provider.
  // Without it the UI keeps the legacy affordance: edit the LAST user
  // message only, GUI-truncation without touching provider context.
  const sessionSupportsRevision = useSessionStore(
    (s) =>
      sessionProviderId != null &&
      s.providers.some((p) => p.id === sessionProviderId && !!p.capabilities.supportsConversationRevision),
  );
  // Project metadata for this session (derived from resolvedSession.projectId
  // in O(projects) instead of re-scanning all sessionsByProject buckets).
  // In Bot contact sessions, `resolvedSession.projectId` is the hidden
  // BOT_HOME_PROJECT_ID (absent from `s.projects`), so fall back to the Bot's
  // effective file workspace root so relative/bare FileLink tokens resolve.
  const activeFilesWs = useActiveFilesWorkspace();
  const sessionProjectId = resolvedSession?.projectId ?? null;
  const sessionProject = useSessionStore((s) =>
    sessionProjectId ? s.projects.find((p) => p.id === sessionProjectId) : undefined,
  );
  const projectPath =
    sessionProject?.path ?? (isActive && isBotContact ? activeFilesWs.path : null);
  const projectName =
    sessionProject?.name ?? (isActive && isBotContact ? (activeFilesWs.name ?? "") : "");
  // Pending AskUserQuestion (per-session bucket — another tab's question
  // does not clobber this one).
  const pendingQuestion = useSessionStore((s) => s.pendingQuestionBySession[sessionId] ?? null);
  const dismissQuestion = useSessionStore((s) => s.dismissQuestion);
  const submitQuestion = useSessionStore((s) => s.submitQuestion);
  // (No sessionId filter needed — the bucket lookup above already scopes
  // to this session.)
  const activeQuestion = pendingQuestion?.questions ?? null;
  // Pending tool-approval queue. Select this session's head approval directly
  // so tabs without a pending approval don't re-render when other sessions'
  // approvals churn.
  const headApproval = useSessionStore(
    (s) => s.pendingApprovals.find((p) => p.sessionId === sessionId) ?? null,
  );
  const decideApproval = useSessionStore((s) => s.decideApproval);
  // Pending ExitPlanMode plan approval (one-at-a-time per session). The
  // model drafted a plan in plan mode and is awaiting the user's
  // approve/reject decision before executing.
  const pendingPlanApproval = useSessionStore(
    (s) => s.pendingPlanApprovalBySession[sessionId] ?? null,
  );
  const submitPlanApproval = useSessionStore((s) => s.submitPlanApproval);
  const handoffPlanApproval = useSessionStore((s) => s.handoffPlanApproval);
  const dismissQuestionFor = useSessionStore((s) => s.dismissQuestionFor);
  const openTab = useSessionStore((s) => s.openTab);
  const allProjects = useSessionStore((s) => s.projects);
  // Only subscribe to cross-session worker/approval maps while this tab is an
  // active Bot contact AND at least one prompt is actually pending anywhere.
  // Otherwise return stable empty constants so `sessionsByBot` / `orchWorkersById`
  // churn never re-renders the entire ChatPane.
  const hasAnyPending = useSessionStore((s) =>
    isActive && isBotContact && Boolean(activeBotContact)
      ? hasAnyPendingAttention(
          s.pendingApprovals,
          s.pendingPlanApprovalBySession,
          s.pendingQuestionBySession,
        )
      : false,
  );
  const watchWorkerPrompts =
    isActive && isBotContact && Boolean(activeBotContact) && hasAnyPending;
  const botSessionsByBot = useBotStore((s) =>
    watchWorkerPrompts ? s.sessionsByBot : EMPTY_BOT_SESSIONS_BY_BOT,
  );
  const orchWorkersById = useSessionStore((s) =>
    watchWorkerPrompts ? s.orchWorkersById : EMPTY_ORCH_WORKERS,
  );
  const pendingApprovals = useSessionStore((s) =>
    watchWorkerPrompts || headApproval !== null ? s.pendingApprovals : EMPTY_PENDING_APPROVALS,
  );
  const pendingPlanApprovalBySession = useSessionStore((s) =>
    watchWorkerPrompts ? s.pendingPlanApprovalBySession : EMPTY_PENDING_PLANS,
  );
  const pendingQuestionBySession = useSessionStore((s) =>
    watchWorkerPrompts ? s.pendingQuestionBySession : EMPTY_PENDING_QUESTIONS,
  );
  // Bot contact chats surface pending tool approvals / plan approvals /
  // AskUserQuestion prompts from their dispatched Workers right inside the
  // Bot chat so users can approve in 1 click without hunting down a Worker tab.
  const workerPendingPrompts = useMemo(() => {
    if (!watchWorkerPrompts || !activeBotContact) return EMPTY_BOT_PENDING_PROMPTS;
    return getWorkerPendingPromptsForBot(
      activeBotContact.id,
      botSessionsByBot,
      orchWorkersById,
      pendingApprovals,
      pendingPlanApprovalBySession,
      pendingQuestionBySession,
    );
  }, [
    watchWorkerPrompts,
    activeBotContact,
    botSessionsByBot,
    orchWorkersById,
    pendingApprovals,
    pendingPlanApprovalBySession,
    pendingQuestionBySession,
  ]);
  const headWorkerPrompt = workerPendingPrompts[0] ?? null;
  // Pre-turn file contents for the Write-tool diff. Built from the per-turn
  // `kind: "turn-files"` blocks in the message stream — each turn records the
  // `before` of every file it touched, so scanning all of them (later turns
  // overwrite earlier ones per filePath) yields the most recent pre-turn
  // content for each path. This is exactly what the Write card's before/after
  // diff wants. Empty until the first turn.files block arrives.
  const liveBefore = useSessionStore((s) =>
    isActive ? (s.liveBeforeBySession[sessionId] ?? EMPTY_LIVE_BEFORE) : frozenLiveBeforeRef.current,
  );
  const settledBeforeCacheRef = useRef<{
    settledCount: number;
    msgs: ChatMessage[];
    map: Map<string, string>;
  } | null>(null);
  const prevBeforeMapRef = useRef<BeforeContentMap>(new Map());
  const beforeMap = useMemo<BeforeContentMap>(() => {
    // Reuse historical turn-files snapshots while streaming so 60 Hz tail
    // deltas don't re-scan every historical message and block on every frame.
    let baseMap: Map<string, string> | null = null;
    let scanStart = 0;
    const prefix = prefixCacheRef.current;
    if (
      isRunning &&
      prefix &&
      messages.length >= prefix.settledCount &&
      prefix.msgs.every((msg, idx) => msg === messages[idx])
    ) {
      const bc = settledBeforeCacheRef.current;
      if (bc && bc.settledCount === prefix.settledCount && bc.msgs === prefix.msgs) {
        baseMap = bc.map;
      } else {
        const hist = new Map<string, string>();
        for (let i = 0; i < prefix.settledCount; i++) {
          for (const b of messages[i].blocks) {
            if (b.kind === "turn-files") {
              for (const f of b.files) {
                if (!f.beforeDeferred) hist.set(f.filePath, f.before);
              }
            }
          }
        }
        settledBeforeCacheRef.current = {
          settledCount: prefix.settledCount,
          msgs: prefix.msgs,
          map: hist,
        };
        baseMap = hist;
      }
      scanStart = prefix.settledCount;
    } else {
      settledBeforeCacheRef.current = null;
    }

    const m: BeforeContentMap = baseMap ? new Map(baseMap) : new Map();
    for (let i = scanStart; i < messages.length; i++) {
      for (const b of messages[i].blocks) {
        if (b.kind === "turn-files") {
          for (const f of b.files) {
            if (!f.beforeDeferred) m.set(f.filePath, f.before);
          }
        }
      }
    }
    for (const [fp, before] of Object.entries(liveBefore)) {
      m.set(fp, before);
    }
    const prev = prevBeforeMapRef.current;
    if (prev.size === m.size) {
      let same = true;
      for (const [k, v] of m) {
        if (!prev.has(k) || prev.get(k) !== v) {
          same = false;
          break;
        }
      }
      if (same) return prev;
    }
    prevBeforeMapRef.current = m;
    return m;
  }, [messages, liveBefore, isRunning]);
  // All plan blocks across this session's message history. Reference-stabilized
  // so 60 Hz streaming text deltas don't pass a fresh array to ActivityCluster.
  const prevPlanBlocksRef = useRef<Extract<Block, { kind: "plan" }>[]>([]);
  const planBlocks = useMemo(() => {
    const next: Extract<Block, { kind: "plan" }>[] = [];
    for (const msg of messages) {
      for (const b of msg.blocks) {
        if (b.kind === "plan") next.push(b);
      }
    }
    const prev = prevPlanBlocksRef.current;
    if (prev.length === next.length && prev.every((b, idx) => b === next[idx])) {
      return prev;
    }
    prevPlanBlocksRef.current = next;
    return next;
  }, [messages]);
  // ── Message bookmarks (selection → "添加书签" → rail node + timeline) ──
  const bookmarks: SessionBookmark[] = useSessionStore((s) =>
    s.bookmarksBySession[sessionId] ?? EMPTY_BOOKMARKS,
  );
  // Bash commands the agent started this session (dev servers, long scripts)
  // — the activity cluster's「运行命令」node, with per-task stop controls.
  const bashTasks = useSessionStore((s) =>
    isActive ? (s.bashTasksBySession[sessionId] ?? EMPTY_BASH_TASKS) : frozenBashTasksRef.current,
  );
  const stopBashTask = useSessionStore((s) => s.stopBashTask);
  const clearSettledTasks = useSessionStore((s) => s.clearSettledTasks);
  // Services the agent started this session, discovered by the main-process
  // port scan — the activity cluster's「服务」node, with open/stop controls.
  const services = useSessionStore((s) =>
    isActive ? (s.servicesBySession[sessionId] ?? EMPTY_SERVICES) : frozenServicesRef.current,
  );

  useEffect(() => {
    if (!isActive) return;
    frozenMessagesRef.current = messages;
    frozenIsRunningRef.current = isRunning;
    frozenHasRunningSubagentsRef.current = hasRunningSubagents;
    frozenRunningStartedAtRef.current = runningTurnStartedAt;
    frozenRunningModelRef.current = runningTurnModel;
    frozenTodosRef.current = todos;
    frozenSubagentsRef.current = subagents;
    frozenBashTasksRef.current = bashTasks;
    frozenServicesRef.current = services;
    frozenLiveBeforeRef.current = liveBefore;
    frozenUpstreamIssueRef.current = upstreamIssue;
  }, [
    isActive,
    messages,
    isRunning,
    hasRunningSubagents,
    runningTurnStartedAt,
    runningTurnModel,
    todos,
    subagents,
    bashTasks,
    services,
    liveBefore,
    upstreamIssue,
  ]);
  const stopService = useSessionStore((s) => s.stopService);
  const openUrlInBrowser = useSessionStore((s) => s.openUrlInBrowser);
  const automations = useSessionStore((s) => s.automations);
  const automationsLoaded = useSessionStore((s) => s.automationsLoaded);
  const loadAutomations = useSessionStore((s) => s.loadAutomations);
  const openSchedPanel = useSessionStore((s) => s.openSchedPanel);
  const setTaskScheduleEditorOpen = useSessionStore((s) => s.setTaskScheduleEditorOpen);
  // Side chats parented to THIS session — the capsule's「子会话」node. The
  // bucket normally fills when the right panel's ask tab mounts, but the
  // capsule must reflect them without that, so this pane hydrates on mount
  // too (cheap, idempotent, races benignly with the panel's own refresh).
  const hydrateSideChats = useSessionStore((s) => s.hydrateSideChats);
  const sideChats = useSessionStore(
    (s) => s.sideChatsByParent[sessionId] ?? EMPTY_SIDE_SESSIONS,
  );
  // Primitive "which side chats have a live turn" signature — a string keeps
  // the subscription stable (a fresh Set per store write would loop), the Set
  // is then derived in a memo.
  const sideChatRunningKey = useSessionStore((s) =>
    (s.sideChatsByParent[sessionId] ?? EMPTY_SIDE_SESSIONS)
      .map((x) => (s.runningBySession[x.id] ? "1" : "0"))
      .join(""),
  );
  const sideChatRunningIds = useMemo(() => {
    const ids = new Set<string>();
    for (let i = 0; i < sideChats.length && i < sideChatRunningKey.length; i++) {
      if (sideChatRunningKey[i] === "1") ids.add(sideChats[i].id);
    }
    return ids;
  }, [sideChats, sideChatRunningKey]);

  useEffect(() => {
    void hydrateSideChats(sessionId);
  }, [sessionId, hydrateSideChats]);

  useEffect(() => {
    if (!automationsLoaded) void loadAutomations();
  }, [automationsLoaded, loadAutomations]);

  const sessionBotId = effectiveBotSession?.botId ?? activeBotContact?.id ?? null;
  const scopedProjectId = effectiveBotSession?.projectId ?? null;
  const prevScopedAutomationsRef = useRef<Automation[]>(EMPTY_AUTOMATIONS);
  const scopedAutomations = useMemo(() => {
    const next = filterAutomationsForScope(automations, {
      botId: sessionBotId,
      projectId: scopedProjectId,
    });
    if (next.length === 0) {
      prevScopedAutomationsRef.current = EMPTY_AUTOMATIONS;
      return EMPTY_AUTOMATIONS;
    }
    const prev = prevScopedAutomationsRef.current;
    if (prev.length === next.length && prev.every((a, i) => a === next[i])) {
      return prev;
    }
    prevScopedAutomationsRef.current = next;
    return next;
  }, [automations, sessionBotId, scopedProjectId]);

  const hasSessionSched = scopedAutomations.length > 0;
  const hasInFlightSched = scopedAutomations.some(isInFlightAutomation);

  // Whether this session has anything for the activity cluster to show. The
  // cluster owns the per-kind empty checks; ChatPane needs only this aggregate
  // so it can skip mounting it at all in a session with no activity.
  const hasActivity =
    todos.length > 0 ||
    subagents.length > 0 ||
    planBlocks.length > 0 ||
    bookmarks.length > 0 ||
    bashTasks.length > 0 ||
    services.length > 0 ||
    sideChats.length > 0 ||
    hasSessionSched ||
    hasInFlightSched;
  const addBookmark = useSessionStore((s) => s.addBookmark);
  const removeBookmark = useSessionStore((s) => s.removeBookmark);
  const renameBookmark = useSessionStore((s) => s.renameBookmark);
  const askInSideChat = useSessionStore((s) => s.askInSideChat);
  const openSubagentTranscript = useSessionStore((s) => s.openSubagentTranscript);
  const pendingBookmarkJump = useSessionStore((s) => s.pendingBookmarkJump);
  const clearPendingBookmarkJump = useSessionStore((s) => s.clearPendingBookmarkJump);
  const sideChatSeed = useSessionStore((s) => s.sideChatSeedBySession[sessionId]);
  const drainSideChatSeed = useSessionStore((s) => s.drainSideChatSeed);
  // Floating [copy | add bookmark] toolbar anchored to the current text
  // selection inside the message stream. Local UI state is fine here: the
  // document holds exactly ONE selection and only the frontmost pane can
  // receive the mouseup that opens the toolbar (background tabs are
  // display:none, no mouse events).
  const [selectionToolbar, setSelectionToolbar] = useState<SelectionToolbarState | null>(null);
  // Fly-to-capsule animation: a small dot travels from the selection to the
  // status capsule right after adding a bookmark. Carries only the start
  // point; the target rect is read live (the capsule segment may be mounting
  // for the very first time as the optimistic count lands).
  const [bookmarkFlyFrom, setBookmarkFlyFrom] = useState<{ top: number; left: number } | null>(null);
  // Message-stream container (selection-ownership check) and the activity
  // rail's bookmark node (fly-animation target), both scoped to THIS pane
  // instance. The fly lands on the bookmark NODE rather than the rail as a
  // whole so the dot visibly arrives where the bookmark went.
  const streamAreaRef = useRef<HTMLDivElement>(null);
  const bookmarkNodeRef = useRef<HTMLDivElement>(null);
  // Reference-stable list of user messages — unchanged across streaming deltas
  // so MessageTimeline, historyTexts, and lastUserMessageId skip 60 Hz churn.
  const prevUserMessagesRef = useRef<ChatMessage[]>(EMPTY_MESSAGES);
  const userMessages = useMemo(() => {
    const next: ChatMessage[] = [];
    for (const m of messages) {
      if (m.role === "user") next.push(m);
    }
    const prev = prevUserMessagesRef.current;
    if (prev.length === next.length && prev.every((m, idx) => m === next[idx])) {
      return prev;
    }
    prevUserMessagesRef.current = next;
    return next;
  }, [messages]);
  // Messages this thread's user has previously sent, oldest → newest, as
  // plain text. Drives the Up/Down history recall in the composer. Derived
  // from `userMessages` so streaming deltas never rebuild it.
  const historyTexts = useMemo(() => {
    const out: string[] = [];
    for (const m of userMessages) {
      for (const b of m.blocks) {
        if (b.kind === "text" && b.text.trim().length > 0) {
          out.push(b.text);
          break;
        }
      }
    }
    return out;
  }, [userMessages]);
  // The textarea is blocked while a turn is running, a backgrounded subagent
  // is still in flight, or a tool approval is awaiting the user's decision —
  // the approval panel takes the place of the input area entirely so the user
  // can't type a competing prompt.
  const inputBlocked = sessionBusy || !!headApproval;
  // Any of the three bottom prompts (tool approval / plan approval / question)
  // currently visible. When one is shown the composer card is hidden in single-pane
  // mode - the prompt takes its place in the flow, pushing the message stream up
  // instead of overlaying it. In split-pane mode (composerPortalTarget != null),
  // the card stays visible in the shared bottom strip but locked.
  const hasPendingPrompt = !!headApproval || !!pendingPlanApproval || !!pendingQuestion;
  // The TEXTAREA specifically: unlocked while a turn is running so the user
  // can type ahead and enqueue the next prompt. Hard-locked whenever a prompt
  // (tool approval / plan approval / question) is pending.
  const textareaLocked = hasPendingPrompt;
  // Voice model selected AND downloaded — the mic button stays hidden until
  // the user sets one up in Settings → 语音输入 (refreshed when the dialog
  // closes, so a first download makes the button appear without a restart).
  const voiceModelReady = useSessionStore((s) => s.voiceModelReady);

  // Per-session prompt queue (FIFO). Survives tab switches — it lives in the
  // store, not component state, so draining from the turn-done handler can
  // reach it without a component reference. Stable EMPTY_PROMPT_QUEUE ref so
  // the selector never returns a fresh [] (would re-render forever).
  const queue: QueuedPrompt[] = useSessionStore(
    (s) => s.promptQueueBySession[sessionId] ?? EMPTY_PROMPT_QUEUE,
  );
  const enqueuePrompt = useSessionStore((s) => s.enqueuePrompt);
  const removeQueuedPrompt = useSessionStore((s) => s.removeQueuedPrompt);
  const clearPromptQueue = useSessionStore((s) => s.clearPromptQueue);
  const sendQueuedPromptNow = useSessionStore((s) => s.sendQueuedPromptNow);
  const reorderPromptQueue = useSessionStore((s) => s.reorderPromptQueue);

  // Keep live composer text in a ref instead of React state so ordinary typing
  // never re-renders this 8k-line ChatPane on every keystroke. Only the empty↔
  // non-empty boolean (`hasTypedText`) is React state for send/recall UI.
  const valueRef = useRef<string>(
    useSessionStore.getState().composerDraftBySession[sessionId]?.text ?? "",
  );
  const [hasTypedText, setHasTypedText] = useState<boolean>(
    () => valueRef.current.trim() !== "",
  );
  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const draftDirtyRef = useRef(false);
  // ── Up/Down history recall ──
  // recallActive: the composer currently holds a recalled past message and
  // Up/Down should keep cycling history (until the user edits the text).
  // historyIndex: the recalled message's index into historyTexts (-1 = none).
  // recallFillRef: guards handleChange so the content change triggered by OUR
  // own setText fill doesn't exit recall mode — only a real user edit does.
  const [recallActive, setRecallActive] = useState(false);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const recallFillRef = useRef(false);
  const [showJumpBottom, setShowJumpBottom] = useState(false);
  // Inline-edit mode for a user message. When set, the MessageRow with this id
  // swaps its bubble for an inline editor. Cleared on submit/cancel. Null when
  // no message is being edited.
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  // Retract (撤回) flow: the message the confirm dialog is armed against, plus
  // the scope choice (false = only this message + its reply; true = cascade,
  // also clear every later turn). The dialog is the two-step confirmation the
  // destructive option demands — the cascade deletes whole turns from BOTH the
  // view and the model's context.
  const [retractTarget, setRetractTarget] = useState<ChatMessage | null>(null);
  const [forkTarget, setForkTarget] = useState<{ messageId?: string } | null>(null);
  const virtualListRef = useRef<LegendListRef>(null);
  // Recompute the "jump to bottom" button visibility from the live scroll
  // state. Returns true if the list is near the bottom (button hidden), false
  // otherwise. Used both by the onScroll handler and the data-change effect so
  // the button stays correct when content grows without a scroll event (e.g.
  // streaming deltas append while the user is parked mid-history).
  //
  // LegendList's `getState()` exposes three relevant values:
  //   - scroll        : current scroll offset from the top
  //   - scrollLength  : the *viewport* height (NOT total content height!)
  //   - contentLength : total scrollable content height
  // Distance from the bottom is therefore `contentLength - scroll - scrollLength`
  // (mirrors the library's own `distanceFromEnd` in checkAtBottom.ts). The
  // previous code used `scrollLength - scroll`, which treats the viewport
  // height as the content height and only surfaces the button after scrolling
  // up past ~one viewport minus 80px.
  const recomputeNearBottom = useCallback((): boolean => {
    const state = virtualListRef.current?.getState();
    if (!state) return true; // no list yet -> treat as "at bottom" (no button)
    const distanceFromEnd = state.contentLength - state.scroll - state.scrollLength;
    return distanceFromEnd < NEAR_BOTTOM_THRESHOLD;
  }, []);
  // Briefly suspend maintainScrollAtEnd while a TurnPanel expands/collapses.
  // Two suspension levels:
  //  - "layout" (manual user toggle): drop the itemLayout/layout triggers so
  //    LegendList stops snapping scroll to hold the bottom pinned on EVERY
  //    item-height change of the 200ms transition — that snap per frame
  //    shoved the expanded content upward ("往上挤") and the two animations
  //    beat against each other ("闪一下"). dataChange stays on so live
  //    streaming still auto-follows new messages.
  //  - "full" (the one-shot fold-away of a just-completed turn): ALSO drop
  //    dataChange. The turn.done regroup itself is a data change, and
  //    turn-files/plan cards keep landing for a few hundred ms after the
  //    turn ends — a live dataChange snap would yank scroll against the
  //    running fold transition.
  const [anchorSuspension, setAnchorSuspension] = useState<"layout" | "full" | null>(null);
  // Explicit user-intent lock: set synchronously the instant the user wheels
  // or swipes upward on the main stream (or scrolls past NEAR_BOTTOM_THRESHOLD)
  // so LegendList's maintainScrollAtEnd never fights them or snaps back down.
  const [userPausedFollow, setUserPausedFollow] = useState(false);
  const userPausedFollowRef = useRef(false);
  const lastUserScrollUpAtRef = useRef(0);
  const setUserPausedFollowSync = useCallback((next: boolean) => {
    if (userPausedFollowRef.current === next) return;
    userPausedFollowRef.current = next;
    setUserPausedFollow(next);
  }, []);
  useEffect(() => {
    lastUserScrollUpAtRef.current = 0;
    setUserPausedFollowSync(false);
  }, [sessionId, setUserPausedFollowSync]);
  const pauseBottomAnchorTimer = useRef<number | null>(null);
  const settleScrollTimer = useRef<number | null>(null);
  // Ref mirroring msgToRenderIndex for stable-identity scroll callbacks.
  const msgToRenderIndexRef = useRef<Map<string, number>>(new Map());
  /** (Re)arm the anchor-suspension window. Shared by pauseBottomAnchor and
   *  the turn-end focus scroll, which needs a longer window than the fold so
   *  its aim/retry passes finish before bottom-anchoring comes back. */
  const holdAnchorSuspension = useCallback((mode: "layout" | "full", ms: number) => {
    setAnchorSuspension(mode);
    if (pauseBottomAnchorTimer.current != null) {
      window.clearTimeout(pauseBottomAnchorTimer.current);
    }
    pauseBottomAnchorTimer.current = window.setTimeout(() => {
      pauseBottomAnchorTimer.current = null;
      setAnchorSuspension(null);
    }, ms);
  }, []);
  // 展开的折叠卡经 StreamAnchorPauseContext 各持有一个 hold；只要有 hold 在
  // 外（计数 > 0），高度触发的底部钉住就同步派生为挂起态（同一帧 render 即
  // 生效，避免旧 useEffect 延迟一帧导致 LegendList 先贴底再被拽回的跳动）。
  // 释放时补一个短窗兜住收起瞬间的高度变化。计数由卡片点击配对增减，卸载中
  // 的展开卡经 hook 的 cleanup 释放，不会泄漏。
  const [foldAnchorHolds, setFoldAnchorHolds] = useState(0);
  const holdStreamAnchor = useCallback(
    (on: boolean) => {
      setFoldAnchorHolds((c) => Math.max(0, c + (on ? 1 : -1)));
      if (!on) {
        holdAnchorSuspension("layout", TURN_FOLD_MS + 60);
      }
    },
    [holdAnchorSuspension],
  );
  /** Scroll the given message to the top of the viewport ("re-anchor to the
   *  question"): the turn ended with the question pushed out above, so bring
   *  it back and let the answer sit below. Same aim-then-locate scheme as
   *  jumpToMessage but top-aligned and without the flash — this is an
   *  automatic navigation, not a response to a click. */
  const scrollToMessageTop = useCallback((messageId: string) => {
    const ref = virtualListRef.current;
    const root = streamAreaRef.current;
    if (!ref || !root) return;
    const index = msgToRenderIndexRef.current.get(messageId);
    if (index === undefined) return;
    const ALIGN_MARGIN = 8;

    const alignMountedRow = (): boolean => {
      const row = root.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`);
      const scroller = row ? findScrollParent(row, root) : null;
      if (!row || !scroller) return false;
      const delta = row.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      if (Math.abs(delta) > 2) {
        scroller.scrollTo({
          top: Math.max(scroller.scrollTop + delta - ALIGN_MARGIN, 0),
          behavior: "smooth",
        });
      }
      return true;
    };

    let attempts = 0;
    const locate = async (): Promise<void> => {
      attempts += 1;
      if (alignMountedRow()) return;
      if (attempts >= 5) return;
      // Row not mounted — re-aim with drift correction from any mounted
      // message row (same pass as jumpToMessage's retry).
      const state = ref.getState();
      let aim = state.positionAtIndex(index);
      const refEl = root.querySelector("[data-message-id]");
      const refId = refEl?.getAttribute("data-message-id") ?? null;
      const refIdx = refId ? msgToRenderIndexRef.current.get(refId) : undefined;
      if (refEl instanceof HTMLElement && refIdx !== undefined) {
        const refScroller = findScrollParent(refEl, root);
        if (refScroller) {
          const actual =
            refScroller.scrollTop +
            (refEl.getBoundingClientRect().top - refScroller.getBoundingClientRect().top);
          const claimed = state.positionAtIndex(refIdx);
          if (Number.isFinite(claimed)) aim += actual - claimed;
        }
      }
      await ref.scrollToOffset({ offset: Math.max(aim - ALIGN_MARGIN, 0), animated: false });
      window.setTimeout(() => void locate(), 120);
    };

    void (async () => {
      const state = ref.getState();
      await ref.scrollToOffset({
        offset: Math.max(state.positionAtIndex(index) - ALIGN_MARGIN, 0),
        animated: false,
      });
      await locate();
    })();
  }, []);
  /** Scroll smoothly back to the start of the turn whose footer button was
   *  clicked (the `.chat-turn` container for grouped turns, or the standalone
   *  message row for single assistant replies). */
  const scrollToTurnTop = useCallback(
    (triggerEl: HTMLElement, fallbackMessageId?: string) => {
      const root = streamAreaRef.current;
      if (!root) return;
      const target =
        triggerEl.closest("[data-turn-top]") ??
        triggerEl.closest("[data-message-id]");
      const scroller = target ? findScrollParent(target, root) : null;
      if (target && scroller) {
        const ALIGN_MARGIN = 12;
        const delta = target.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
        scroller.scrollTo({
          top: Math.max(scroller.scrollTop + delta - ALIGN_MARGIN, 0),
          behavior: "smooth",
        });
        return;
      }
      if (fallbackMessageId) scrollToMessageTop(fallbackMessageId);
    },
    [scrollToMessageTop],
  );
  const pauseBottomAnchor = useCallback(
    (opts?: { suspendDataChange?: boolean }) => {
      const mode: "layout" | "full" = opts?.suspendDataChange ? "full" : "layout";
      // Budgets derive from the fold's own duration (TURN_FOLD_MS) so the
      // suspension always outlives the animation: a shorter budget would
      // re-enable bottom anchoring mid-fold and snap scroll against a moving
      // height ("闪一下"). "full" also covers the turn-files / plan cards that
      // land just after turn.done.
      holdAnchorSuspension(mode, mode === "full" ? TURN_FOLD_MS + 180 : TURN_FOLD_MS + 60);
      if (mode === "full") {
        // After the fold transition settles, glide smoothly to the bottom ONLY
        // if the user was following along (never hijack when they scrolled up).
        const shouldFollow = !userPausedFollowRef.current && recomputeNearBottom();
        if (settleScrollTimer.current != null) {
          window.clearTimeout(settleScrollTimer.current);
        }
        // Glide back only AFTER the fold has finished — firing while it is
        // still shrinking fights the transition and reads as a hitch.
        settleScrollTimer.current = window.setTimeout(() => {
          settleScrollTimer.current = null;
          if (!shouldFollow || userPausedFollowRef.current || sessionBusyRef.current) return;
          void virtualListRef.current?.scrollToEnd({ animated: true });
        }, TURN_FOLD_MS + 60);
      }
    },
    [recomputeNearBottom, holdAnchorSuspension],
  );
  // Session switch / unmount mid-transition: drop pending timers so they
  // never fire against a stale list.
  useEffect(
    () => () => {
      if (pauseBottomAnchorTimer.current != null) window.clearTimeout(pauseBottomAnchorTimer.current);
      if (settleScrollTimer.current != null) window.clearTimeout(settleScrollTimer.current);
    },
    [],
  );
  // Rich-text editor handle (replaces the old <textarea> ref). Exposes
  // focus/serialize/insertSkill/etc. — see ComposerEditor.tsx.
  const editorRef = useRef<ComposerEditorHandle>(null);
  /** Guards the one-shot "scroll to bottom on session open" effect. Reset to
   *  false on mount (keyed by sessionId upstream, so a switch re-mounts us).
   *  Set true after the first successful scroll so streaming appends after that
   *  respect the user's scroll position (maintainScrollAtEnd handles the
   *  follow-along case) instead of yanking them back down. */
  const initialScrollDoneRef = useRef(false);
  // ── Composer inline pickers (@ mention / / slash) ──
  // "picker" drives a single floating list above the textarea. Only one of
  // mention/slash is active at a time. `triggerStart` is the index of the
  // leading @ or / so we can delete the whole token on pick / cancel.
  type PickerKind = "mention" | "slash" | null;
  const [pickerKind, setPickerKind] = useState<PickerKind>(null);
  const [pickerQuery, setPickerQuery] = useState("");
  const triggerStartRef = useRef<number | null>(null);
  // Anchor rect for the floating picker (the textarea's box, refreshed on open).
  const [pickerAnchor, setPickerAnchor] = useState<DOMRect | null>(null);
  // "attach" mode: opened by the bottom-left + button (not by typing @). Same
  // UI as mention but multi-select and not tied to a textarea token.
  const [attachPickerOpen, setAttachPickerOpen] = useState(false);
  const [sessionRefPickerOpen, setSessionRefPickerOpen] = useState(false);
  const [sessionRefAnchor, setSessionRefAnchor] = useState<DOMRect | null>(null);
  const [attachPickerQuery, setAttachPickerQuery] = useState("");
  const [attachAnchor, setAttachAnchor] = useState<DOMRect | null>(null);
  // Content tags: long/multi-line pastes promoted to chips above the
  // textarea so they don't bury the input area. Ephemeral per-turn UI
  // state (cleared on send). See lib/contentTag.ts for the promote rules.
  const [tags, setTags] = useState<ContentTag[]>(
    () => useSessionStore.getState().composerDraftBySession[sessionId]?.tags ?? [],
  );
  // Staged user-attached images (paste / OS picker) — thumbnail chips above
  // the editor, sent inline with the prompt as base64 content blocks.
  const [pendingImages, setPendingImages] = useState<PendingImage[]>([]);
  // In-flight mobile HTTP file/video uploads shown as progress chips above the editor.
  const [uploadingItems, setUploadingItems] = useState<
    Array<{ id: string; name: string; progress: number }>
  >([]);
  // Active lightbox index for previewing staged composer images; null = closed.
  const [pendingImagePreviewIdx, setPendingImagePreviewIdx] = useState<number | null>(null);
  const pendingImageMediaItems = useMemo<MediaItem[]>(
    () =>
      pendingImages.map((img) => ({
        kind: "image",
        src: img.dataUrl,
        alt: img.name,
        name: img.name,
      })),
    [pendingImages],
  );
  // Whether a file-tree drag is currently hovering over the composer —
  // drives a highlight ring so the drop target is discoverable.
  const [dragOver, setDragOver] = useState(false);
  // Send "launch" feedback (方案 B 质感): a one-shot class on the send button
  // playing the icon fly-out-and-return + halo pulse for ~0.5s after a prompt
  // actually leaves the composer (sent or enqueued). Cleared on animationend.
  const [sendLaunching, setSendLaunching] = useState(false);
  // Which tag's preview popover is open (by id); null = none.
  const [openTagId, setOpenTagId] = useState<string | null>(null);
  // Which queued-prompt card is expanded (by id); null = all collapsed.
  const [expandedQueueId, setExpandedQueueId] = useState<string | null>(null);
  // HTML5 drag-and-drop reorder state for the prompt queue.
  const [draggedQueueId, setDraggedQueueId] = useState<string | null>(null);
  const [dragOverQueueId, setDragOverQueueId] = useState<string | null>(null);
  // Refs to each chip's DOM node, keyed by tag id. Used to measure the
  // clicked chip's bounding box so the preview popover can anchor to its
  // top-right corner.
  const chipRefs = useRef<Map<string, HTMLSpanElement>>(new Map());
  // Bounding box of the chip that opened the current popover. Captured at
  // toggle time (not re-read every render) so the popover stays put even
  // if the chips row reflows while it's open.
  const [anchorRect, setAnchorRect] = useState<DOMRect | null>(null);
  // User-message id → LegendList item index mapping for MessageTimeline, and
  // all-message id → LegendList item index mapping for bookmark jumps.
  // Both map into the folded `listItems` coordinate space (where everything
  // between `liveSpineStart` and `liveSpineEnd` occupies a single list slot)
  // and reuse the previous Map reference when entries haven't changed so
  // streaming deltas don't churn handleVirtualScroll or MessageTimeline.
  const prevUserMsgIndexRef = useRef<Map<string, number>>(new Map());
  const prevMsgIndexRef = useRef<Map<string, number>>(new Map());
  const { userMsgToRenderIndex, msgToRenderIndex } = useMemo(() => {
    const uMap = new Map<string, number>();
    const allMap = new Map<string, number>();
    let listIdx = 0;
    let inLiveSpine = false;
    let liveSpineIdx = 0;
    for (let i = 0; i < renderItems.length; i++) {
      const item = renderItems[i];
      if (item.kind === "liveSpineStart") {
        inLiveSpine = true;
        liveSpineIdx = listIdx;
        continue;
      }
      if (item.kind === "liveSpineEnd") {
        inLiveSpine = false;
        listIdx += 1;
        continue;
      }
      const targetIdx = inLiveSpine ? liveSpineIdx : listIdx;
      if (item.kind === "single") {
        if (item.msg.role === "user") uMap.set(item.msg.id, targetIdx);
        allMap.set(item.msg.id, targetIdx);
      } else if (item.kind === "turnGroup") {
        for (const msg of item.textMsgs) allMap.set(msg.id, targetIdx);
      }
      if (!inLiveSpine) listIdx += 1;
    }

    let stableU = prevUserMsgIndexRef.current;
    if (stableU.size !== uMap.size || Array.from(uMap).some(([k, v]) => stableU.get(k) !== v)) {
      prevUserMsgIndexRef.current = uMap;
      stableU = uMap;
    }
    let stableAll = prevMsgIndexRef.current;
    if (stableAll.size !== allMap.size || Array.from(allMap).some(([k, v]) => stableAll.get(k) !== v)) {
      prevMsgIndexRef.current = allMap;
      stableAll = allMap;
    }
    return { userMsgToRenderIndex: stableU, msgToRenderIndex: stableAll };
  }, [renderItems]);
  // Mirror for the stable-identity scroll callbacks near the anchor-
  // suspension block (they read positions long after the scheduling render).
  useEffect(() => {
    msgToRenderIndexRef.current = msgToRenderIndex;
  }, [msgToRenderIndex]);

  /** Scroll to the message a bookmark/timeline dash points at and flash the
   *  row. Silently no-ops when the id no longer maps (a stale bookmark whose
   *  message was truncated away).
   *
   *  Deterministic aiming via LegendList's own state: `getState().
   *  positionAtIndex(index)` gives the list's current position for the item
   *  (measured when rendered before, 80px-estimate otherwise) and
   *  `scrollToOffset` returns a promise — so we aim, AWAIT the scroll, and
   *  only then look at the DOM. Each retry re-aims with drift correction:
   *  a mounted reference row's real offset vs its claimed positionAtIndex
   *  exposes how far the estimate is off globally, and the correction is
   *  applied to the target. Residual error (and the "reply deep inside a
   *  tall turnGroup" case) is finished off by exact centering of the found
   *  row inside the list's own scroll container. Keyword fallback (excerpt
   *  head) covers the pathological case where the id row can't be found but
   *  its text is mounted. */
  const jumpToMessage = useCallback(
    (messageId: string, excerpt?: string) => {
      const index = msgToRenderIndex.get(messageId);
      const ref = virtualListRef.current;
      const root = streamAreaRef.current;
      if (index === undefined || !ref || !root) return;
      const needle = excerpt?.replace(/\s+/g, " ").trim().slice(0, 48);

      const findRow = (): Element | null => {
        const row = root.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`);
        if (row) return row;
        if (!needle) return null;
        return (
          [...root.querySelectorAll("[data-message-id]")].find((el) =>
            (el.textContent ?? "").replace(/\s+/g, " ").includes(needle),
          ) ?? null
        );
      };

      const centerAndFlash = (row: Element) => {
        const scroller = findScrollParent(row, root);
        // Precise target: the exact text the user had selected, re-found in
        // the rendered markdown (whitespace-normalized match across node
        // boundaries). Full excerpt first; a short prefix as fallback for
        // selections that spanned two messages at add time. Painted via the
        // CSS Custom Highlight API — no DOM mutation for React to clobber.
        let range: Range | null = null;
        if (needle) {
          range = findNormalizedTextRange(row, needle);
          if (!range && needle.length > 16) range = findNormalizedTextRange(row, needle.slice(0, 16));
        }
        if (range && highlightRange(range, 2600)) {
          const rRect = range.getBoundingClientRect();
          if (scroller) {
            const cRect = scroller.getBoundingClientRect();
            const target =
              scroller.scrollTop + (rRect.top - cRect.top) - cRect.height / 2 + rRect.height / 2;
            scroller.scrollTo({ top: Math.max(target, 0), behavior: "smooth" });
          } else {
            row.scrollIntoView({ block: "center", behavior: "smooth" });
          }
          return;
        }
        // Fallback: selection text not found (or no Highlight API) — center
        // and flash the whole row instead.
        if (scroller) {
          const cRect = scroller.getBoundingClientRect();
          const rRect = row.getBoundingClientRect();
          const target =
            scroller.scrollTop + (rRect.top - cRect.top) - cRect.height / 2 + rRect.height / 2;
          scroller.scrollTo({ top: Math.max(target, 0), behavior: "smooth" });
        } else {
          row.scrollIntoView({ block: "center", behavior: "smooth" });
        }
        row.classList.add("bookmark-flash");
        window.setTimeout(() => row.classList.remove("bookmark-flash"), 1400);
      };

      let attempts = 0;
      const locate = async (): Promise<void> => {
        attempts += 1;
        const row = findRow();
        if (row) {
          centerAndFlash(row);
          return;
        }
        if (attempts >= 5) return;
        // Target not mounted — re-aim with drift correction from a mounted
        // reference row, then await the scroll before looking again.
        const state = ref.getState();
        let aim = state.positionAtIndex(index);
        const refEl = root.querySelector("[data-message-id]");
        const refId = refEl?.getAttribute("data-message-id") ?? null;
        const refIdx = refId ? msgToRenderIndex.get(refId) : undefined;
        if (refEl instanceof HTMLElement && refIdx !== undefined) {
          const scroller = findScrollParent(refEl, root);
          if (scroller) {
            const actual =
              scroller.scrollTop +
              (refEl.getBoundingClientRect().top - scroller.getBoundingClientRect().top);
            const claimed = state.positionAtIndex(refIdx);
            if (Number.isFinite(claimed)) aim += actual - claimed;
          }
        }
        await ref.scrollToOffset({ offset: Math.max(aim - state.scrollLength / 4, 0), animated: false });
        window.setTimeout(() => void locate(), 120);
      };

      void (async () => {
        const state = ref.getState();
        await ref.scrollToOffset({
          offset: Math.max(state.positionAtIndex(index) - state.scrollLength / 4, 0),
          animated: false,
        });
        await locate();
      })();
    },
    [msgToRenderIndex],
  );

  // One-shot cross-session jump (the Ctrl+K palette's bookmark result): wait
  // for the target message to land in the stream (openTab's history prefetch
  // is async), then jump + highlight. History fully loaded without the
  // message = stale bookmark (truncated away) — drop the request, the session
  // still opens (the palette's openTab already ran), just without a jump.
  const historyLoaded = useSessionStore((s) => !!s.historyLoadedBySession[sessionId]);
  useEffect(() => {
    if (!pendingBookmarkJump || pendingBookmarkJump.sessionId !== sessionId) return;
    const found = messages.some((m) => m.id === pendingBookmarkJump.messageId);
    if (!found) {
      if (historyLoaded) clearPendingBookmarkJump();
      return;
    }
    clearPendingBookmarkJump();
    jumpToMessage(pendingBookmarkJump.messageId, pendingBookmarkJump.excerpt);
  }, [pendingBookmarkJump, messages, historyLoaded, sessionId, clearPendingBookmarkJump, jumpToMessage]);

  // Cold-eviction self-heal: the store's byte-budget sweep (sessionStore
  // evictColdSessions) may drop this session's parsed transcript while the
  // pane is off-screen. Keep-alive means this component stays mounted hidden,
  // so an off→on screen flip without an activation action (editor-focus
  // overlay exit, split-grid re-show) must re-run the first-page prefetch —
  // otherwise the pane comes back to a permanently empty thread. The prefetch
  // self-dedupes (loading flag) and merges any live-only partial bucket the
  // stream re-created while we were evicted.
  const prefetchSessionMessages = useSessionStore((s) => s.prefetchSessionMessages);
  const onScreen = useSessionStore((s) => isSessionChatOnScreen(sessionId, s));
  useEffect(() => {
    if (!onScreen || historyLoaded) return;
    void prefetchSessionMessages(sessionId);
  }, [onScreen, historyLoaded, sessionId, prefetchSessionMessages]);

  /** mouseup on the message stream: capture the finished text selection and
   *  open the floating [copy | add bookmark] toolbar. Runs after a tick so
   *  the selection is final. Selections outside this pane's container (the
   *  composer, another pane) never reach this — the handler is bound to this
   *  pane's stream area — but the containment check guards selections that
   *  END here after starting elsewhere. */
  const handleStreamMouseUp = useCallback(() => {
    window.setTimeout(() => {
      const container = streamAreaRef.current;
      if (!container) return;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
      const text = sel.toString();
      if (!text || text.trim().length === 0) return;
      const node = sel.anchorNode;
      if (!node || !container.contains(node)) return;
      const element =
        node.nodeType === Node.TEXT_NODE ? node.parentElement : (node as Element);
      const host = element?.closest("[data-message-id]");
      const messageId = host?.getAttribute("data-message-id");
      if (!messageId) return;
      const rect = sel.getRangeAt(0).getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return;
      const role = messages.find((m) => m.id === messageId)?.role;
      setSelectionToolbar({
        rect: { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right },
        text,
        messageId,
        role: role === "user" ? "user" : "assistant",
      });
    }, 0);
  }, [messages]);

  /** Selection-toolbar "add bookmark": persist via the store (optimistic —
   *  the capsule segment appears immediately), start the fly-to-capsule
   *  animation from the selection, clear the selection, toast. */
  const handleAddBookmark = useCallback(
    (sel: SelectionToolbarState) => {
      // Collapse whitespace for the list display; full fidelity isn't needed
      // — the excerpt exists to RECOGNIZE the entry, the jump goes by
      // messageId alone.
      const excerpt = sel.text.trim().replace(/\s+/g, " ").slice(0, 120);
      void addBookmark(sessionId, { messageId: sel.messageId, excerpt, role: sel.role });
      setBookmarkFlyFrom({ top: sel.rect.top, left: (sel.rect.left + sel.rect.right) / 2 });
      window.getSelection()?.removeAllRanges();
      setSelectionToolbar(null);
      useToastStore.getState().push({
        kind: "info",
        title: t("chatStream.bookmark.addedToast"),
      });
    },
    [addBookmark, sessionId, t],
  );

  /** Selection-toolbar "添加到当前聊天": seed THIS pane's composer with the
   *  selected text as a CONTENT CARD above the input (same chip + popover +
   *  compose-at-send pipeline as the side-chat seed / a bulky paste — the
   *  quote can be long, and the card keeps the input area free for the
   *  user's actual question). The chip appearing + editor focus is the
   *  feedback — no toast. */
  const handleAddSelectionToChat = useCallback(
    (sel: SelectionToolbarState) => {
      setTags((prev) => [...prev, makeContentTag(sel.text)]);
      window.getSelection()?.removeAllRanges();
      setSelectionToolbar(null);
      editorRef.current?.focus();
    },
    [],
  );

  /** Selection-toolbar "发送到子会话": route the selected text to the side
   *  chat (opening/creating it), clear the selection, close the toolbar.
   *  The panel opening is itself the feedback — no toast. */
  const handleAskSideChat = useCallback(
    (sel: SelectionToolbarState) => {
      void askInSideChat(sel.text, sel.messageId);
      window.getSelection()?.removeAllRanges();
      setSelectionToolbar(null);
    },
    [askInSideChat],
  );

  // Side-chat seed: text sent from a main-session selection. ChatPane mounts
  // for BOTH main and side sessions — only the side-chat instance finds a
  // seed under its own sessionId. Delivered as a CONTENT CARD above the
  // composer (same chip + popover + compose-at-send pipeline as a bulky
  // paste), not inline text — the quote can be long, and the card keeps the
  // input area free for the user's actual question.
  useEffect(() => {
    if (sideChatSeed === undefined) return;
    drainSideChatSeed(sessionId);
    setTags((prev) => [...prev, makeContentTag(sideChatSeed)]);
    editorRef.current?.focus();
  }, [sideChatSeed, sessionId, drainSideChatSeed]);

  const handleTimelineJump = useCallback(
    (messageId: string, _index: number, excerpt?: string) => {
      jumpToMessage(messageId, excerpt);
    },
    [jumpToMessage],
  );

  const handleJumpToOrigin = useCallback(
    (
      targetMessageId: string,
      meta?: { fromMessageId?: string; fromLabel?: string },
    ) => {
      const currentScroll = virtualListRef.current?.getState().scroll ?? 0;
      if (meta?.fromLabel || meta?.fromMessageId) {
        setJumpBackStack((prev) => [
          ...prev.slice(-7),
          {
            scrollTop: currentScroll,
            messageId: meta.fromMessageId,
            label: meta.fromLabel ?? "",
          },
        ]);
      }
      jumpToMessage(targetMessageId);
    },
    [jumpToMessage],
  );

  const handlePopJumpBack = useCallback(() => {
    setJumpBackStack((prev) => {
      if (prev.length === 0) return prev;
      const top = prev[prev.length - 1]!;
      const rest = prev.slice(0, -1);
      window.requestAnimationFrame(() => {
        if (top.messageId && msgToRenderIndexRef.current.has(top.messageId)) {
          jumpToMessage(top.messageId);
        } else {
          void virtualListRef.current?.scrollToOffset({
            offset: Math.max(0, top.scrollTop),
            animated: true,
          });
        }
      });
      return rest;
    });
  }, [jumpToMessage]);

  const handleJumpToTaskLatest = useCallback(
    (task: BotTaskThread, fromUserMsgId?: string) => {
      const targetId = task.latestReportMessageId ?? task.cardMessageIds[task.cardMessageIds.length - 1];
      if (!targetId) return;
      handleJumpToOrigin(
        targetId,
        fromUserMsgId
          ? { fromMessageId: fromUserMsgId, fromLabel: `#T${task.seq} ${task.shortTitle}` }
          : undefined,
      );
    },
    [handleJumpToOrigin],
  );

  // Escape dismisses the Jump-Back pill when no inline editor or picker is open.
  useEffect(() => {
    if (!isActive || jumpBackStack.length === 0) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (editingMessageId || pickerKind !== null) return;
      setJumpBackStack([]);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isActive, jumpBackStack.length, editingMessageId, pickerKind]);

  // Timeline bookmark dashes: live (non-stale) bookmarks resolved to their
  // message + render index. Reference-stabilized so streaming deltas don't
  // force MessageTimeline to re-render when bookmarks haven't changed.
  const prevBookmarkTimelineRef = useRef(EMPTY_BOOKMARK_TIMELINE);
  const bookmarkedTimelineItems = useMemo(() => {
    if (bookmarks.length === 0) {
      prevBookmarkTimelineRef.current = EMPTY_BOOKMARK_TIMELINE;
      return EMPTY_BOOKMARK_TIMELINE;
    }
    const out: typeof EMPTY_BOOKMARK_TIMELINE = [];
    for (const b of bookmarks) {
      const index = msgToRenderIndex.get(b.messageId);
      if (index === undefined) continue;
      const msg = messages.find((m) => m.id === b.messageId);
      if (msg) out.push({ bookmarkId: b.id, message: msg, index, excerpt: b.excerpt, title: b.title });
    }
    const prev = prevBookmarkTimelineRef.current;
    if (
      prev.length === out.length &&
      prev.every(
        (p, idx) =>
          p.bookmarkId === out[idx].bookmarkId &&
          p.message === out[idx].message &&
          p.index === out[idx].index &&
          p.excerpt === out[idx].excerpt &&
          p.title === out[idx].title,
      )
    ) {
      return prev;
    }
    prevBookmarkTimelineRef.current = out;
    return out;
  }, [bookmarks, messages, msgToRenderIndex]);
  // The user message currently at/above the viewport top — the timeline's
  // accent "you are here" dash. Computed on each scroll event from the
  // virtual list's REAL per-item positions (positionAtIndex); the scroll
  // offset lives only in the handler now.
  const [activeUserId, setActiveUserId] = useState<string | null>(null);

  /** Detect an @ or / trigger token at the caret and drive the inline picker.
   *  - `@` (mention): must be at line start or preceded by whitespace.
   *  - `/` (slash): same boundary rule. Query = chars after the trigger up to
   *    the caret, stopping at whitespace.
   *  Closing the picker happens when the token is broken (space / delete /
   *  caret leaves).
   *
   *  `allowOpen` gates OPENING (not maintaining/closing): deletion keystrokes
   *  pass false so shrinking the text toward an already-typed `@` token (e.g.
   *  backspacing "hello @file world" down past "world") only ever keeps an
   *  open picker in sync or closes it — it never pops one open. Typing the
   *  trigger char itself (or any insertion) passes true, unchanged.
   *
   *  IMPORTANT: skill/command pills serialize as `/name` in the plain-text
   *  representation, so their leading `/` would be mistaken for a freshly-typed
   *  slash trigger. We fetch the pill text ranges from the editor and skip over
   *  them while backtracking - a pill's `/` is never a trigger. */
  const recomputePicker = useCallback(
    (v: string, caret: number, allowOpen = true) => {
      // Locked only when a bottom prompt (approval / question) owns the input
      // area — matching textareaLocked. While a turn is merely RUNNING the
      // picker stays available: the composer accepts typed-ahead prompts, and
      // `/sidechat` in particular exists precisely to be reachable while the
      // main turn streams. Each command's pick handler carries its own
      // busy-guard where one applies (e.g. /compact refuses mid-turn).
      if (textareaLocked) {
        if (pickerKind !== null) setPickerKind(null);
        return;
      }
      // Ranges [start, end) in `v` occupied by skill/command pills. A trigger
      // char found inside one of these is part of a pill, not user input.
      const pillRanges = editorRef.current?.getPillRanges() ?? [];
      /** Is plain-text offset `pos` inside a pill? */
      const inPill = (pos: number) =>
        pillRanges.some(([s, e]) => pos >= s && pos < e);

      // Walk back from the caret to find a trigger char at a valid position.
      let i = caret;
      while (i > 0) {
        // If the char just before `i` sits inside a pill, skip the whole pill
        // and continue backtracking from its start. This prevents the pill's
        // leading `/` (from `/name`) from being treated as a slash trigger.
        if (inPill(i - 1)) {
          const range = pillRanges.find(([s, e]) => i - 1 >= s && i - 1 < e);
          if (range) {
            i = range[0]; // jump to the pill's start offset
            continue;
          }
        }
        const ch = v[i - 1];
        const triggerKind = TRIGGER_CHARS[ch];
        if (triggerKind) {
          // In Bot contact chats, allow `@project` right after Chinese characters,
          // punctuation, or an existing pill (e.g. `修改@x运营官`), while still
          // ignoring email addresses like `user@example.com`.
          const atLineStart =
            i - 1 === 0 ||
            /\s/.test(v[i - 2]) ||
            (isBotContact &&
              triggerKind === "mention" &&
              (inPill(i - 2) || !/[A-Za-z0-9._+-]/.test(v[i - 2])));
          if (!atLineStart) {
            if (pickerKind !== null) setPickerKind(null);
            return;
          }
          const token = v.slice(i, caret);
          // A space within the token means the user moved past it - close.
          if (/\s/.test(token)) {
            if (pickerKind !== null) setPickerKind(null);
            return;
          }
          const kind = triggerKind;
          if (pickerKind !== kind) {
            // A deletion pass may keep an already-open picker in sync (query
            // updates below) but must not open a fresh one.
            if (!allowOpen) return;
            triggerStartRef.current = i - 1;
            const rect = editorRef.current?.getRect();
            if (rect) setPickerAnchor(rect);
            setPickerKind(kind);
          }
          setPickerQuery(token);
          return;
        }
        if (/\s/.test(ch)) break;
        i -= 1;
      }
      if (pickerKind !== null) setPickerKind(null);
    },
    [textareaLocked, pickerKind, isBotContact],
  );

  // ── File pill ↔ file tag sync (inline @-mention mode) ──
  // With the inline setting on, a referenced file lives in the editor as an
  // atomic `@<basename>` pill while `tags` (the send-path source of truth for
  // the `@path` prompt lines and attachment cards) stays the data model. Two
  // directions keep them in lockstep:
  //  * pill → tag (prune, called from handleChange): a pill deleted in the
  //    editor (Backspace removes it whole) removes the matching file tag, so
  //    the ENTIRE reference goes — visible text and attachment together.
  //  * tag → pill (the effect after the draft-persistence block): every file
  //    tag without a pill gets one — converted in place from a plain
  //    `@name` marker for restored drafts / queued-prompt edits, appended at
  //    the end for chip-era references (setting toggled on mid-draft, file
  //    drops, tree context-menu drains). Without this, hiding the chip row
  //    in inline mode would make chip-only references invisible AND
  //    unremovable.
  // The ref holds the pill-path set seen at the last observation; only paths
  // that DISAPPEARED prune their tags, so setting-off chips (never pillated)
  // are never touched by the prune.
  const filePillPathsRef = useRef<Set<string>>(new Set());
  const projectPillIdsRef = useRef<Set<string>>(new Set());
  const peerBotPillIdsRef = useRef<Set<string>>(new Set());

  const pruneFileTagsFromPills = useCallback(() => {
    const paths = new Set(editorRef.current?.getFilePillPaths() ?? []);
    const prev = filePillPathsRef.current;
    if (prev.size > 0 || paths.size > 0) {
      const removed = [...prev].filter((p) => !paths.has(p));
      filePillPathsRef.current = paths;
      if (removed.length > 0) {
        setTags((t) => {
          const next = t.filter(
            (tg) => !(tg.kind === "file" && tg.filePath && removed.includes(tg.filePath)),
          );
          return next.length === t.length ? t : next;
        });
      }
    }

    // Mirror Bot-only `@project` and `@PeerBot` inline pill deletions (Backspace) back into `tags`.
    const pluginPillIds = editorRef.current?.getPluginPillIds() ?? [];
    const currentProjectPills = new Set(
      pluginPillIds
        .filter((id) => id.startsWith("bot-project:"))
        .map((id) => id.slice("bot-project:".length)),
    );
    const prevProjects = projectPillIdsRef.current;
    if (prevProjects.size > 0 || currentProjectPills.size > 0) {
      const removedProjects = [...prevProjects].filter((id) => !currentProjectPills.has(id));
      projectPillIdsRef.current = currentProjectPills;
      if (removedProjects.length > 0) {
        setTags((t) => {
          const next = t.filter(
            (tg) =>
              !(
                tg.kind === "project" &&
                tg.projectMeta &&
                removedProjects.includes(tg.projectMeta.projectId)
              ),
          );
          return next.length === t.length ? t : next;
        });
      }
    }

    const currentPeerBotPills = new Set(
      pluginPillIds
        .filter((id) => id.startsWith("bot-peer:"))
        .map((id) => id.slice("bot-peer:".length)),
    );
    const prevPeerBots = peerBotPillIdsRef.current;
    if (prevPeerBots.size > 0 || currentPeerBotPills.size > 0) {
      const removedPeerBots = [...prevPeerBots].filter((id) => !currentPeerBotPills.has(id));
      peerBotPillIdsRef.current = currentPeerBotPills;
      if (removedPeerBots.length > 0) {
        setTags((t) => {
          const next = t.filter(
            (tg) =>
              !(
                tg.kind === "bot" &&
                tg.botMeta &&
                removedPeerBots.includes(tg.botMeta.botId)
              ),
          );
          return next.length === t.length ? t : next;
        });
      }
    }
  }, []);

  const tagsRef = useRef<ContentTag[]>(tags);
  tagsRef.current = tags;
  const recallActiveRef = useRef(recallActive);
  recallActiveRef.current = recallActive;
  const pickerKindRef = useRef<PickerKind>(pickerKind);
  pickerKindRef.current = pickerKind;

  const flushComposerDraft = useCallback((targetSessionId: string) => {
    if (draftTimerRef.current !== null) {
      clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
    }
    draftDirtyRef.current = false;
    const text = valueRef.current;
    const curTags = tagsRef.current;
    if (text.trim() === "" && curTags.length === 0) {
      useSessionStore.getState().clearComposerDraft(targetSessionId);
      return;
    }
    const currentHtml = editorRef.current?.getHTML();
    const existingHtml =
      useSessionStore.getState().composerDraftBySession[targetSessionId]?.html ?? "";
    useSessionStore.getState().saveComposerDraft(targetSessionId, {
      text,
      html: currentHtml || existingHtml,
      tags: curTags,
    });
  }, []);

  const scheduleComposerDraftSave = useCallback(
    (immediate = false) => {
      const text = valueRef.current;
      const curTags = tagsRef.current;
      if (text.trim() === "" && curTags.length === 0) {
        if (draftTimerRef.current !== null) {
          clearTimeout(draftTimerRef.current);
          draftTimerRef.current = null;
        }
        draftDirtyRef.current = false;
        useSessionStore.getState().clearComposerDraft(sessionId);
        return;
      }
      if (immediate) {
        flushComposerDraft(sessionId);
        return;
      }
      draftDirtyRef.current = true;
      if (draftTimerRef.current !== null) {
        clearTimeout(draftTimerRef.current);
      }
      draftTimerRef.current = setTimeout(() => {
        draftTimerRef.current = null;
        flushComposerDraft(sessionId);
      }, COMPOSER_DRAFT_DEBOUNCE_MS);
    },
    [sessionId, flushComposerDraft],
  );

  const setComposerValue = useCallback(
    (
      next: string | ((prev: string) => string),
      opts?: { skipDraftWrite?: boolean; flushDraftNow?: boolean },
    ) => {
      const resolved = typeof next === "function" ? next(valueRef.current) : next;
      valueRef.current = resolved;
      const nextHasText = resolved.trim() !== "";
      setHasTypedText((prev) => (prev === nextHasText ? prev : nextHasText));
      if (!opts?.skipDraftWrite) {
        scheduleComposerDraftSave(Boolean(opts?.flushDraftNow));
      }
    },
    [scheduleComposerDraftSave],
  );

  /** Content-change handler from the rich-text editor. The editor reports its
   *  plain-text-with-skills representation plus the transaction's net size
   *  delta; we keep a mirror in `valueRef` (for empty-state checks + enqueue) and
   *  re-run trigger detection. A net deletion (backspace / cut) may maintain
   *  or close the inline picker but never opens one — otherwise deleting text
   *  after an existing `@` token pops the mention picker the moment the caret
   *  backs into it. A change that is NOT our own history-recall fill means the
   *  user typed/edited — exit recall mode so Up/Down return to caret
   *  navigation, and re-run trigger detection. Recall fills (applyHistory) are
   *  not user edits: they stay in recall mode and skip trigger detection so a
   *  recalled `/command` or `@file` doesn't pop the picker open mid-recall. */
  const handleChange = (text: string, textDelta: number) => {
    // Mirror pill deletions into the tag list BEFORE any early return below —
    // skip the two ProseMirror doc walks when no pills/pill-backed tags exist.
    if (
      filePillPathsRef.current.size > 0 ||
      projectPillIdsRef.current.size > 0 ||
      peerBotPillIdsRef.current.size > 0 ||
      tagsRef.current.some((tg) => tg.kind === "file" || tg.kind === "project" || tg.kind === "bot")
    ) {
      pruneFileTagsFromPills();
    }
    setComposerValue(text);
    if (useSessionStore.getState().schedHintVisibleBySession[sessionId]) {
      useSessionStore.getState().hideSchedPromptHint(sessionId);
    }
    if (recallFillRef.current) {
      recallFillRef.current = false;
      if (pickerKindRef.current !== null) setPickerKind(null);
      return;
    }
    if (recallActiveRef.current) {
      setRecallActive(false);
      setHistoryIndex(-1);
    }
    // Fast path: when no inline picker is open and the text contains no `@`/`/`
    // trigger character, skip both getCaretOffset() and getPillRanges() walks.
    if (pickerKindRef.current !== null || HAS_TRIGGER_CHAR_RE.test(text)) {
      const caret = editorRef.current?.getCaretOffset() ?? -1;
      if (caret >= 0) recomputePicker(text, caret, textDelta >= 0);
    }
  };

  const handleChangeRef = useRef(handleChange);
  handleChangeRef.current = handleChange;
  const stableHandleChange = useCallback(
    (text: string, textDelta: number) => handleChangeRef.current(text, textDelta),
    [],
  );

  /** Fill the editor with the history message at `idx`, entering recall mode.
   *  The fill is marked via recallFillRef so handleChange (fired
   *  synchronously by setText → onUpdate) doesn't interpret it as a user edit
   *  and exit recall. */
  const applyHistory = useCallback(
    (idx: number) => {
      const text = historyTexts[idx];
      if (text === undefined) return;
      setHistoryIndex(idx);
      setRecallActive(true);
      recallFillRef.current = true;
      editorRef.current?.setText(text);
      setComposerValue(text);
    },
    [historyTexts, setComposerValue],
  );

  /** Up arrow: recalls the most recent sent message when idle, otherwise one
   *  step OLDER. No-op at the oldest entry. */
  const handleHistoryUp = useCallback(() => {
    if (historyTexts.length === 0) return;
    const nextIdx =
      recallActive && historyIndex >= 0 ? historyIndex - 1 : historyTexts.length - 1;
    if (nextIdx < 0) return; // already at the oldest
    applyHistory(nextIdx);
  }, [historyTexts, recallActive, historyIndex, applyHistory]);

  /** Down arrow: recalls one step NEWER; past the newest clears the editor
   *  and exits recall. No-op before any message has been recalled. */
  const handleHistoryDown = useCallback(() => {
    if (historyTexts.length === 0) return;
    if (!recallActive || historyIndex < 0) return; // nothing recalled yet
    const nextIdx = historyIndex + 1;
    if (nextIdx >= historyTexts.length) {
      // Newest + 1 → clear the editor and leave recall mode.
      setRecallActive(false);
      setHistoryIndex(-1);
      recallFillRef.current = true;
      editorRef.current?.setText("");
      setComposerValue("");
      return;
    }
    applyHistory(nextIdx);
  }, [historyTexts, recallActive, historyIndex, applyHistory, setComposerValue]);

  /** Whether the composer's bare Up/Down arrows should be intercepted for
   *  history recall: when the composer is empty (the recall trigger), or
   *  already mid-recall with the recalled text still unedited. Locked while a
   *  question/approval owns the input area. */
  const recallEnabled =
    !textareaLocked && historyTexts.length > 0 && (!hasTypedText || recallActive);

  /** Whether the composer holds anything sendable (typed text, attachment
   *  chips, or staged images). Drives the send button's enablement AND the
   *  busy-state stop/send toggle: while a turn is running, an empty composer
   *  keeps the stop button (interrupt); the moment the user types, the button
   *  flips to send — which enqueues the prompt into the 排队 chips instead of
   *  starting a new turn. */
  const hasComposerContent = hasTypedText || tags.length > 0 || pendingImages.length > 0;

  // Inline @-mention mode: file references render as pills INSIDE the editor,
  // so file chips leave the tag row (paste/element tags keep their cards —
  // they have no inline representation). `tags` itself is untouched: it stays
  // the send-path source of truth (`@path` lines + attachment cards).
  const visibleTags = useMemo(
    () =>
      tags.filter(
        (tg) =>
          !(inlineFileMention && tg.kind === "file") &&
          !(isBotContact && tg.kind === "project"),
      ),
    [tags, inlineFileMention, isBotContact],
  );

  // ── Composer draft persistence ──
  // The store's composerDraftBySession holds each thread's unsent input so it
  // survives this pane unmounting (single-mode thread switch, tab close).
  // Keystrokes debounce writes (`scheduleComposerDraftSave`), and unmount /
  // session switch flushes any dirty draft immediately so nothing is lost.
  useEffect(() => {
    const draft = useSessionStore.getState().composerDraftBySession[sessionId];
    if (draft && (draft.text || draft.tags.length > 0)) {
      if (editorRef.current) {
        if (draft.html) editorRef.current.setHTML(draft.html);
        else if (draft.text) editorRef.current.setText(draft.text);
      }
      setComposerValue(draft.text, { skipDraftWrite: true });
      if (draft.tags.length > 0) setTags(draft.tags);
    }
    return () => {
      if (draftDirtyRef.current) {
        flushComposerDraft(sessionId);
      } else if (draftTimerRef.current !== null) {
        clearTimeout(draftTimerRef.current);
        draftTimerRef.current = null;
      }
    };
  }, [sessionId, setComposerValue, flushComposerDraft]);

  // Persist tag additions/removals immediately (infrequent, never per-keystroke).
  const prevTagsForDraftRef = useRef(tags);
  useEffect(() => {
    if (prevTagsForDraftRef.current === tags) return;
    prevTagsForDraftRef.current = tags;
    flushComposerDraft(sessionId);
  }, [tags, sessionId, flushComposerDraft]);

  // Tag → pill direction of the file-pill sync (see the block above). Runs
  // after the draft-restore effect by declaration order, so a restored
  // draft's plain `@name` markers are pillified in the same commit. The
  // prune baseline is refreshed even when the setting is off — pills from an
  // inline-on era can still sit in the doc, and deleting them must still
  // prune their tags.
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    const pillPaths = new Set(editor.getFilePillPaths());
    filePillPathsRef.current = pillPaths;
    const restoredPluginPills = editor.getPluginPillIds();
    projectPillIdsRef.current = new Set(
      restoredPluginPills
        .filter((id) => id.startsWith("bot-project:"))
        .map((id) => id.slice("bot-project:".length)),
    );
    peerBotPillIdsRef.current = new Set(
      restoredPluginPills
        .filter((id) => id.startsWith("bot-peer:"))
        .map((id) => id.slice("bot-peer:".length)),
    );
    if (!inlineFileMention) return;
    // Pills without a tag RESTORE the tag (undo after a Backspace brought
    // the pill back; without this the send would silently drop the `@path`
    // line while the visible pill claims the file is referenced). Gated to
    // inline mode: with the setting off, a chip's × deliberately removes the
    // tag while its pill-era text may still sit in the doc — resurrecting
    // the card would fight that explicit removal.
    const orphanPills = [...pillPaths].filter(
      (p) => !tags.some((tg) => tg.kind === "file" && tg.filePath === p),
    );
    if (orphanPills.length > 0) {
      // appendUniqueFileTags dedupes against `prev`, so this adds exactly the
      // orphan paths; the effect re-runs once on the new tags array, finds no
      // orphans, and stops.
      setTags((prev) => appendUniqueFileTags(prev, orphanPills));
    }
    const missing: FilePillEntry[] = [];
    for (const tg of tags) {
      if (tg.kind === "file" && tg.filePath && !pillPaths.has(tg.filePath)) {
        missing.push({ path: tg.filePath, label: fileBaseName(tg.filePath) });
      }
    }
    if (missing.length === 0) return;
    editor.convertFileMarkersToPills(missing);
    // Converters/appenders above dispatch transactions (→ onChange →
    // handleChange refreshes `value`); no state is set here, so this effect
    // only re-runs when `tags` or the setting actually change.
  }, [tags, inlineFileMention]);

  /** Remove the trigger token (`@query` or `/query`) from the editor. */
  const clearTriggerToken = useCallback(() => {
    const start = triggerStartRef.current;
    if (start === null || !editorRef.current) {
      setPickerKind(null);
      return;
    }
    const caret = editorRef.current.getCaretOffset();
    if (caret < 0) {
      setPickerKind(null);
      return;
    }
    editorRef.current.deleteTextRange(start, caret);
    setComposerValue((v) => v.slice(0, start) + v.slice(caret));
    setPickerKind(null);
    triggerStartRef.current = null;
    requestAnimationFrame(() => editorRef.current?.setCaretOffset(start));
  }, [setComposerValue]);

  /** Add files (from mention or attach picker) as file tags. */
  const addFileTags = useCallback(
    (files: FileSearchEntry[]) => {
      if (files.length > 0) {
        setTags((prev) => appendUniqueFileTags(prev, files.map((f) => f.path)));
      }
    },
    [],
  );

  /** Add a skill (from the `/` picker) as an atomic skill tag. Unlike
   *  text-insertion, a skill tag can be removed only as a whole (via its ×
   *  button) and survives as a standalone block in the message stream. */
  // Drain the per-session "add to chat" queue. Other surfaces (e.g. the
  // file-tree context menu) push absolute paths into the queue via
  // `enqueueChatFile`; this effect materializes them as file-reference tags
  // in the composer. Subscribe to this session's queue so the effect fires
  // whenever it becomes non-empty, then drain (read + clear) and convert.
  const chatFileQueue = useSessionStore((s) =>
    sessionId ? s.chatFileQueueBySession[sessionId] ?? EMPTY_CHAT_QUEUE : EMPTY_CHAT_QUEUE,
  );
  // Cached skill list for the `/` menu. Loaded per active project by the store
  // (initDeferred + selectProject); read here as a stable reference.
  const skills = useSessionStore((s) => s.skills);
  const drainChatFileQueue = useSessionStore((s) => s.drainChatFileQueue);
  useEffect(() => {
    if (chatFileQueue.length === 0) return;
    const paths = drainChatFileQueue(sessionId);
    if (paths.length === 0) return;
    setTags((prev) => appendUniqueFileTags(prev, paths));
  }, [chatFileQueue, drainChatFileQueue, sessionId]);

  const chatSessionRefQueue = useSessionStore((s) =>
    sessionId
      ? s.chatSessionRefQueueBySession[sessionId] ?? EMPTY_SESSION_REF_QUEUE
      : EMPTY_SESSION_REF_QUEUE,
  );
  const drainChatSessionRefQueue = useSessionStore((s) => s.drainChatSessionRefQueue);
  useEffect(() => {
    if (chatSessionRefQueue.length === 0) return;
    const refs = drainChatSessionRefQueue(sessionId);
    if (refs.length === 0) return;
    setTags((prev) => appendUniqueSessionTags(prev, refs, sessionId));
    requestAnimationFrame(() => editorRef.current?.focus());
  }, [chatSessionRefQueue, drainChatSessionRefQueue, sessionId]);

  // Element-pick drain: the embedded browser panel enqueues picked DOM
  // elements (selector + outerHTML + url) into chatElementQueueBySession;
  // materialize them as element tags here. Same one-shot hand-off pattern as
  // the file queue above. Each pick becomes its own chip (multi-select).
  const chatElementQueue = useSessionStore((s) =>
    sessionId ? s.chatElementQueueBySession[sessionId] ?? EMPTY_ELEMENT_QUEUE : EMPTY_ELEMENT_QUEUE,
  );
  const drainChatElementQueue = useSessionStore((s) => s.drainChatElementQueue);
  useEffect(() => {
    if (chatElementQueue.length === 0) return;
    const els = drainChatElementQueue(sessionId);
    if (els.length === 0) return;
    setTags((prev) => [...prev, ...els.map(makeElementTag)]);
  }, [chatElementQueue, drainChatElementQueue, sessionId]);

  const chatAnnotationQueue = useSessionStore((s) =>
    sessionId
      ? s.chatAnnotationQueueBySession[sessionId] ?? EMPTY_ANNOTATION_QUEUE
      : EMPTY_ANNOTATION_QUEUE,
  );
  const drainChatAnnotationQueue = useSessionStore((s) => s.drainChatAnnotationQueue);
  useEffect(() => {
    if (chatAnnotationQueue.length === 0) return;
    const batches = drainChatAnnotationQueue(sessionId);
    if (batches.length === 0) return;
    setTags((prev) => [...prev, ...batches.map((b) => makeAnnotationTag(b))]);
  }, [chatAnnotationQueue, drainChatAnnotationQueue, sessionId]);

  const chatElementAnnotationQueue = useSessionStore((s) =>
    sessionId
      ? s.chatElementAnnotationQueueBySession[sessionId] ?? EMPTY_ELEMENT_ANNOTATION_QUEUE
      : EMPTY_ELEMENT_ANNOTATION_QUEUE,
  );
  const drainChatElementAnnotationQueue = useSessionStore(
    (s) => s.drainChatElementAnnotationQueue,
  );
  useEffect(() => {
    if (chatElementAnnotationQueue.length === 0) return;
    const batches = drainChatElementAnnotationQueue(sessionId);
    if (batches.length === 0) return;
    setTags((prev) => [...prev, ...batches.map((b) => makeElementAnnotationsTag(b))]);
  }, [chatElementAnnotationQueue, drainChatElementAnnotationQueue, sessionId]);

  /** Mention picker confirm: drop the @token, add a file tag, refocus. With
   *  the inline-mention setting on (issue #22 follow-up), the token is
   *  replaced by an ATOMIC file pill (`@<basename>`, hover = full path) that
   *  lives inline where the user typed the reference — no top-left card, and
   *  a single Backspace removes the whole reference (pill + file tag, via
   *  the prune in handleChange). The full `@path` still reaches the model
   *  via the prompt tail at send. */
  const handleMentionPick = useCallback(
    (files: FileSearchEntry[]) => {
      addFileTags(files);
      if (inlineFileMention) {
        const editor = editorRef.current;
        const start = triggerStartRef.current;
        const caret = editor?.getCaretOffset() ?? -1;
        if (editor && start !== null && caret >= 0) {
          editor.insertFilePills(
            files.map((f) => ({ path: f.path, label: f.name })),
            start,
            caret,
          );
        } else {
          // Degenerate trigger state (no editor / lost caret) — still keep
          // the reference visible: append the pill at the end.
          editor?.appendFilePills(files.map((f) => ({ path: f.path, label: f.name })));
        }
        if (editor) {
          // Refresh the mirrored text so empty-state / enqueue stay in sync.
          // The insert above already fired onChange; this reads the final
          // state (NEVER append markers manually — that would double them).
          setComposerValue(editor.getTextWithSkills());
        }
        setPickerKind(null);
        triggerStartRef.current = null;
      } else {
        clearTriggerToken();
      }
    },
    [addFileTags, clearTriggerToken, inlineFileMention, setComposerValue],
  );

  const closeInlinePicker = useCallback(() => {
    setPickerKind(null);
  }, []);

  const selectedBotProjectIds = useMemo(
    () =>
      tags
        .filter((tg) => tg.kind === "project" && tg.projectMeta)
        .map((tg) => tg.projectMeta!.projectId),
    [tags],
  );

  const selectedPeerBotIds = useMemo(
    () =>
      tags
        .filter((tg) => tg.kind === "bot" && tg.botMeta)
        .map((tg) => tg.botMeta!.botId),
    [tags],
  );

  /** Bot-only `@PeerBot` mention confirm: replace `@query` with an atomic
   *  inline pill (`@PeerBotName`) and record a deduplicated `bot` tag so the
   *  current Bot receives the exact `targetBotId` to delegate to on send. */
  const handlePickPeerBot = useCallback((peerBot: Bot) => {
    const pillId = `bot-peer:${peerBot.id}`;
    const editor = editorRef.current;
    const start = triggerStartRef.current;
    const caret = editor?.getCaretOffset() ?? -1;
    if (editor && start !== null && caret >= start) {
      editor.insertPluginPill(pillId, peerBot.name, start, caret);
    } else if (editor && start !== null) {
      const fullLen = editor.getTextWithSkills().length;
      editor.insertPluginPill(pillId, peerBot.name, start, Math.max(start, fullLen));
    } else {
      editor?.appendPluginPill(pillId, peerBot.name);
    }
    peerBotPillIdsRef.current.add(peerBot.id);
    setTags((prev) => {
      if (prev.some((tg) => tg.kind === "bot" && tg.botMeta?.botId === peerBot.id)) {
        return prev;
      }
      return [
        ...prev,
        makeBotTag({
          botId: peerBot.id,
          name: peerBot.name,
          slug: peerBot.slug,
          description: peerBot.description,
          avatarColor: peerBot.avatar.color,
          avatarIcon: peerBot.avatar.icon,
        }),
      ];
    });
    if (editor) {
      setComposerValue(editor.getTextWithSkills());
    }
    setPickerKind(null);
    triggerStartRef.current = null;
  }, [setComposerValue]);

  /** Bot-only `@project` mention confirm: replace `@query` with an atomic
   *  inline pill (`@ProjectName`) and record a deduplicated `project` tag so
   *  the Bot receives the exact `projectId` on send. */
  const handlePickBotProject = useCallback((project: Project) => {
    const pillId = `bot-project:${project.id}`;
    const editor = editorRef.current;
    const start = triggerStartRef.current;
    const caret = editor?.getCaretOffset() ?? -1;
    if (editor && start !== null && caret >= start) {
      editor.insertPluginPill(pillId, project.name, start, caret);
    } else if (editor && start !== null) {
      const fullLen = editor.getTextWithSkills().length;
      editor.insertPluginPill(pillId, project.name, start, Math.max(start, fullLen));
    } else {
      editor?.appendPluginPill(pillId, project.name);
    }
    projectPillIdsRef.current.add(project.id);
    setTags((prev) => {
      if (prev.some((tg) => tg.kind === "project" && tg.projectMeta?.projectId === project.id)) {
        return prev;
      }
      return [
        ...prev,
        makeProjectTag({ projectId: project.id, name: project.name, path: project.path }),
      ];
    });
    if (editor) {
      setComposerValue(editor.getTextWithSkills());
    }
    setPickerKind(null);
    triggerStartRef.current = null;
  }, [setComposerValue]);

  /** Switch the `@query` token to `@<prefix>:` so the user immediately searches
   *  that plugin's mention candidates without closing the picker. */
  const handleSelectPluginPrefix = useCallback((desc: PluginMentionDescriptor) => {
    const editor = editorRef.current;
    const start = triggerStartRef.current;
    const caret = editor?.getCaretOffset() ?? -1;
    const nextToken = `@${desc.effectivePrefix}:`;
    if (editor && start !== null && caret >= 0) {
      editor.replaceTextRange(start, caret, nextToken);
      setComposerValue(editor.getTextWithSkills());
      setPickerQuery(`${desc.effectivePrefix}:`);
      setPickerKind("mention");
    }
  }, [setComposerValue]);

  /** Confirm a concrete plugin mention candidate: clear `@<prefix>:<query>`
   *  and attach a `pluginMention` chip whose context resolves before send. */
  const handlePickPluginMention = useCallback(
    (desc: PluginMentionDescriptor, cand: PluginMentionCandidate) => {
      const ref = {
        pluginKey: desc.pluginKey,
        mentionId: desc.mentionId,
        itemId: cand.id,
        label: cand.label,
        prefix: desc.effectivePrefix,
      };
      setTags((prev) => {
        if (
          prev.some(
            (tg) =>
              tg.kind === "pluginMention" &&
              tg.pluginMentionMeta?.pluginKey === ref.pluginKey &&
              tg.pluginMentionMeta?.mentionId === ref.mentionId &&
              tg.pluginMentionMeta?.itemId === ref.itemId,
          )
        ) {
          return prev;
        }
        return [...prev, makePluginMentionTag(ref)];
      });
      clearTriggerToken();
    },
    [clearTriggerToken],
  );

  /** Switch the `@query` token to `@notify:` so the user can pick a specific webhook channel. */
  const handleSelectWebhookNotifyPrefix = useCallback(() => {
    const editor = editorRef.current;
    const start = triggerStartRef.current;
    const caret = editor?.getCaretOffset() ?? -1;
    const nextToken = "@notify:";
    if (editor && start !== null && caret >= 0) {
      editor.replaceTextRange(start, caret, nextToken);
      setComposerValue(editor.getTextWithSkills());
      setPickerQuery("notify:");
      setPickerKind("mention");
    }
  }, [setComposerValue]);

  /** Exit a scoped `@<prefix>:` or `@notify:` drill-in back to the top-level
   *  mention tabs while preserving the active category tab inside the picker. */
  const handleExitScopedMention = useCallback(() => {
    const editor = editorRef.current;
    const start = triggerStartRef.current;
    const caret = editor?.getCaretOffset() ?? -1;
    if (editor && start !== null && caret >= start) {
      editor.replaceTextRange(start, caret, "@");
      setComposerValue(editor.getTextWithSkills());
      setPickerQuery("");
      setPickerKind("mention");
    }
  }, [setComposerValue]);

  /** Confirm `@notify` (null = all enabled channels) or `@notify:<channel>`:
   *  attach a deduplicated `webhookNotify` tag chip and clear the `@` trigger token. */
  const handlePickWebhookNotify = useCallback(
    (channel: WebhookChannel | null) => {
      setTags((prev) => {
        if (!channel) {
          // Picking "all enabled channels" replaces any channel-specific notify tags.
          const alreadyAll = prev.some(
            (tg) => tg.kind === "webhookNotify" && !tg.webhookNotifyMeta?.channelId,
          );
          if (alreadyAll) return prev;
          const withoutNotify = prev.filter((tg) => tg.kind !== "webhookNotify");
          return [...withoutNotify, makeWebhookNotifyTag()];
        }
        // Picking a specific channel replaces an "all channels" tag and deduplicates by id.
        if (
          prev.some(
            (tg) =>
              tg.kind === "webhookNotify" &&
              tg.webhookNotifyMeta?.channelId === channel.id,
          )
        ) {
          return prev;
        }
        const withoutAll = prev.filter(
          (tg) => !(tg.kind === "webhookNotify" && !tg.webhookNotifyMeta?.channelId),
        );
        return [
          ...withoutAll,
          makeWebhookNotifyTag({
            channelId: channel.id,
            channelName: channel.name,
            channelKind: channel.kind,
          }),
        ];
      });
      clearTriggerToken();
    },
    [clearTriggerToken],
  );

  /** Slash picker confirm: replace the `/query` trigger token in the editor
   *  with an inline skill pill (an atomic, non-editable node), then continue
   *  typing after it. The pill is `/name` when serialized, sent in place. */
  const handleSlashPick = useCallback(
    (skill: SkillInfo) => {
      const start = triggerStartRef.current;
      if (start === null || !editorRef.current) {
        setPickerKind(null);
        return;
      }
      const caret = editorRef.current.getCaretOffset();
      if (caret < 0) {
        setPickerKind(null);
        return;
      }
      editorRef.current.insertSkill(skill, start, caret);
      setPickerKind(null);
      triggerStartRef.current = null;
      // Refresh the mirrored text so empty-state / enqueue stay in sync.
      setComposerValue(editorRef.current.getTextWithSkills());
    },
    [setComposerValue],
  );

  /** Built-in command confirm (`/compact` / `/init` / `/browser` / `/sidechat` / `/schedule` / `/orch` / `/plugin`).
   *  Unlike skills (which become inline sky-blue pills), built-in commands have
   *  bespoke behavior:
   *  - `compact`: immediately send `/compact` as a turn to the agent so it
   *    summarizes and releases context. No-op while a turn is running.
   *  - `init` / `schedule` / `browser` / `plugin`: insert an atomic inline command pill
   *    (`⌘ /name`) into the editor so the user can type their instruction right
   *    after the pill without dumping template text.
   *  - `sidechat`: pure navigation — open the right-panel quick-ask tab. No
   *    prompt is inserted; deliberately NOT gated on sessionBusy, since asking
   *    beside a RUNNING turn is the feature's whole point. */
  const handleBuiltInPick = useCallback(
    (cmd: BuiltInCommand) => {
      if (cmd.kind === "compact") {
        // Refuse while a turn is in flight; the agent can't process a second
        // prompt concurrently and compact mid-turn is undefined.
        setPickerKind(null);
        if (sessionBusy) return;
        clearTriggerToken();
        void sendPrompt("/compact", undefined, undefined, undefined, undefined, undefined, sessionId);
        return;
      }
      if (cmd.kind === "new-topic") {
        setPickerKind(null);
        if (sessionBusy) return;
        clearTriggerToken();
        triggerStartRef.current = null;
        const sess = useSessionStore.getState().getSessionById(sessionId);
        if (sess?.kind === "bot" && sess.botId) {
          void useBotStore
            .getState()
            .resetBotContext(sess.botId, sessionId)
            .then(() => {
              useToastStore.getState().push({
                kind: "info",
                title: t("bots.contact.contextResetToast"),
              });
            })
            .catch((err) => {
              useToastStore.getState().push({
                kind: "error",
                title: t("bots.contact.contextResetFailed", { error: (err as Error).message }),
              });
            });
        }
        return;
      }
      if (cmd.kind === "schedule" && isAutomationSession) {
        setPickerKind(null);
        clearTriggerToken();
        triggerStartRef.current = null;
        return;
      }
      if (cmd.kind === "sidechat") {
        // Drop the `/sidechat` trigger token and navigate away — the editor
        // stays empty (nothing was meant to be sent).
        setPickerKind(null);
        clearTriggerToken();
        triggerStartRef.current = null;
        openSideChatPanel();
        return;
      }
      // `init` / `schedule` / `browser`: replace the `/query` trigger token
      // with an inline command pill (visually distinct from skill pills). Order
      // matters: read the trigger range + caret and insert the pill BEFORE
      // closing the picker, mirroring handleSlashPick - closing first can blur
      // the editor and make getCaretOffset return -1.
      const start = triggerStartRef.current;
      if (start === null || !editorRef.current) {
        setPickerKind(null);
        return;
      }
      const caret = editorRef.current.getCaretOffset();
      if (caret < 0) {
        setPickerKind(null);
        return;
      }
      editorRef.current.insertCommandPill(cmd.name, start, caret);
      setPickerKind(null);
      triggerStartRef.current = null;
      // Refresh the mirrored text so empty-state / enqueue stay in sync.
      setComposerValue(editorRef.current.getTextWithSkills());
    },
    [sessionBusy, isAutomationSession, clearTriggerToken, sendPrompt, t, sessionId, openSideChatPanel, setComposerValue],
  );

  /** Open the attach picker from the bottom-left + button. */
  const openAttachPicker = useCallback(() => {
    if (inputBlocked) return;
    const rect = editorRef.current?.getRect();
    if (rect) setAttachAnchor(rect);
    setAttachPickerQuery("");
    setAttachPickerOpen(true);
  }, [inputBlocked]);

  const openSessionRefPicker = useCallback(() => {
    if (inputBlocked) return;
    const rect = editorRef.current?.getRect();
    if (rect) setSessionRefAnchor(rect);
    setSessionRefPickerOpen(true);
  }, [inputBlocked]);

  /** 在光标处插入触发字符(`/` 或 `@`),交给 recomputePicker 打开对应的
   *  内联选择器 — 与手动输入走完全相同的链路,选中插入 / 关闭等行为全部
   *  复用。触发字符必须位于行首或空白之后才会被识别,光标前是普通字符时
   *  先补一个换行;编辑器失焦时(点菜单/提示的常态)getCaretOffset 返回
   *  -1,回退到文本末尾。供 "+" 菜单「斜杠命令」与空输入框的提示行共用。 */
  const insertTriggerChar = useCallback((ch: string) => {
    if (inputBlocked) return;
    const editor = editorRef.current;
    if (!editor) return;
    const text = editor.getTextWithSkills();
    const caret = editor.getCaretOffset();
    const pos = caret >= 0 ? caret : text.length;
    const needsNewline = pos > 0 && !/\s/.test(text[pos - 1] ?? "");
    editor.setCaretOffset(pos);
    editor.insertText(needsNewline ? `\n${ch}` : ch);
  }, [inputBlocked]);

  const handleAttachPick = useCallback(
    (files: FileSearchEntry[]) => {
      addFileTags(files);
      // Inline mode: the file chip is hidden from the tag row, so the
      // reference must appear in the editor itself — append a pill at the end
      // (no caret steal; the existing rAF focus below restores the editor).
      if (inlineFileMention) {
        editorRef.current?.appendFilePills(
          files.map((f) => ({ path: f.path, label: f.name })),
        );
      }
      setAttachPickerOpen(false);
      requestAnimationFrame(() => editorRef.current?.focus());
    },
    [addFileTags, inlineFileMention],
  );

  const handleSessionRefPick = useCallback(
    (picked: Session[]) => {
      setTags((prev) =>
        appendUniqueSessionTags(
          prev,
          picked.map((s) => ({
            sessionId: s.id,
            title: s.title,
            providerId: s.providerId,
            projectId: s.projectId,
          })),
          sessionId,
        ),
      );
      setSessionRefPickerOpen(false);
      requestAnimationFrame(() => editorRef.current?.focus());
    },
    [sessionId],
  );

  // Paste-to-card threshold (user-configurable). When a paste exceeds this
  // many chars (or spans > 3 lines), it's promoted to a chip instead of
  // inserted inline. Driven by the "常规 → 粘贴卡片阈值" setting. The
  // plain-text-paste preference (issue #23) bypasses the promotion entirely —
  // every paste inserts inline, threshold notwithstanding.
  const pasteTagThresholdChars = useSessionStore((s) => s.pasteTagThresholdChars);
  const pastePlainText = useSessionStore((s) => s.pastePlainText);

  /** Promote a bulky paste to a content-tag chip. Forwarded to the editor,
   *  which calls this instead of inserting long/multi-line text inline. */
  const handlePromotePaste = useCallback((text: string) => {
    setTags((prev) => [...prev, makeContentTag(text)]);
  }, []);

  /** Expand a paste-tag's content back into the composer as inline text and
   *  remove the chip. Only called for paste tags (file/element tags carry an
   *  @path reference, not user text). The editor's insertText inserts at the
   *  caret without clearing existing content. */
  const handleExpandTag = useCallback(
    (tagId: string) => {
      const tag = tags.find((t) => t.id === tagId);
      if (tag) editorRef.current?.insertText(tag.content);
      setTags((prev) => prev.filter((t) => t.id !== tagId));
      setOpenTagId(null);
      setAnchorRect(null);
      requestAnimationFrame(() => editorRef.current?.focus());
    },
    [tags],
  );

  // Ceiling for clipboard-pasted external files (renderer-side guard; the
  // main-side schema caps the base64 payload too). Larger pastes are skipped
  // with a toast instead of failing the IPC.
  const PASTE_FILE_MAX_BYTES = 50 * 1024 * 1024;

  /** Stage an image (name + data URL) as a pending inline image — thumbnail
   *  chip now, base64 content block at send. Shared by OS paste and the OS
   *  image picker. */
  const stageImage = useCallback((name: string, dataUrl: string) => {
    setPendingImages((prev) => {
      if (prev.length >= MAX_PENDING_IMAGES) {
        useToastStore.getState().push({
          kind: "warning",
          title: t("chat.toast.tooManyImages"),
          body: t("chat.toast.tooManyImagesBody", { n: MAX_PENDING_IMAGES }),
        });
        return prev;
      }
      return [
        ...prev,
        {
          id: `img_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          name,
          dataUrl,
        },
      ];
    });
  }, [t]);

  /** Read an image File into a data URL and stage it. Files without a MIME
   *  type (older clipboard copies) default to image/png — prepareImageForSend
   *  re-encodes via canvas anyway when the bytes aren't actually PNG. */
  const stageImageFile = useCallback(
    (file: File) => {
      if (file.size > PASTE_FILE_MAX_BYTES) {
        useToastStore.getState().push({
          kind: "warning",
          title: t("chat.toast.imageTooLarge"),
          body: t("chat.toast.tooLargeBody", { name: file.name }),
        });
        return;
      }
      // Some clipboard sources (older image copies) yield an empty File.name —
      // fall back to a name derived from the MIME type.
      const name =
        file.name || (file.type ? `pasted-${file.type.split("/").pop() || "image"}` : "pasted-image");
      const mime = file.type.startsWith("image/") ? file.type : "image/png";
      void file
        .arrayBuffer()
        .then((buf) => toBase64(new Uint8Array(buf)))
        .then((data) => stageImage(name, `data:${mime};base64,${data}`))
        .catch((err) => {
          console.warn("stage pasted image failed:", err);
        });
    },
    [stageImage, t],
  );

  /** OS image picker (file:pickImages — main reads the files itself). */
  const handlePickImages = useCallback(async () => {
    if (inputBlocked) return;
    try {
      const res = await api.file.pickImages({});
      for (const img of res.images) {
        stageImage(img.name, `data:${img.mimeType};base64,${img.data}`);
      }
      if (res.skipped.length > 0) {
        useToastStore.getState().push({
          kind: "warning",
          title: t("chat.toast.imagesSkipped"),
          body: t("chat.toast.imagesSkippedBody", {
            names: res.skipped.join(locale === "en" ? ", " : "、"),
          }),
        });
      }
    } catch (err) {
      console.warn("pickImages failed:", err);
    }
  }, [inputBlocked, stageImage, t, locale]);

  /** Upload non-image files (videos, documents, archives, etc.) from the mobile
   *  browser to the PC host via streaming `POST /api/upload`, attaching each
   *  saved path as a file tag so the agent and viewer can access it. */
  const uploadMobileFiles = useCallback(
    async (files: File[]) => {
      if (files.length === 0) return;
      const maxMb = Math.round(MOBILE_UPLOAD_MAX_BYTES / (1024 * 1024));
      await Promise.all(
        files.map(async (file) => {
          const name = file.name || "attachment.bin";
          if (file.size > MOBILE_UPLOAD_MAX_BYTES) {
            useToastStore.getState().push({
              kind: "warning",
              title: t("chat.toast.fileTooLarge"),
              body: t("chat.toast.uploadTooLargeBody", { name, mb: maxMb }),
            });
            return;
          }
          const uploadId = `up_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
          setUploadingItems((prev) => [...prev, { id: uploadId, name, progress: 0 }]);
          try {
            const res = await uploadMobileFile(file, (pct) => {
              setUploadingItems((prev) =>
                prev.map((it) => (it.id === uploadId ? { ...it, progress: pct } : it)),
              );
            });
            setTags((prev) => [...prev, makeFileTag(res.path, res.name)]);
          } catch (err) {
            useToastStore.getState().push({
              kind: "warning",
              title: t("chat.toast.uploadFailed"),
              body: (err as Error).message || name,
            });
          } finally {
            setUploadingItems((prev) => prev.filter((it) => it.id !== uploadId));
          }
        }),
      );
    },
    [t],
  );

  /** Mobile video picker (`<input type=file accept="video/*">`) → upload to PC. */
  const handlePickVideos = useCallback(async () => {
    if (inputBlocked) return;
    try {
      const files = await pickBrowserFiles({ accept: "video/*", multiple: true });
      await uploadMobileFiles(files);
    } catch (err) {
      console.warn("pickVideos failed:", err);
    }
  }, [inputBlocked, uploadMobileFiles]);

  /** Mobile general attachment picker (`<input type=file>`) — raster images
   *  stage inline for vision models; everything else (videos, docs, code,
   *  archives) streams to the PC host and attaches as a file tag. */
  const handlePickLocalFiles = useCallback(async () => {
    if (inputBlocked) return;
    try {
      const files = await pickBrowserFiles({ multiple: true });
      const toUpload: File[] = [];
      for (const file of files) {
        const mime = file.type.toLowerCase();
        if (
          ["image/jpeg", "image/png", "image/gif", "image/webp"].includes(mime) &&
          file.size <= PASTE_FILE_MAX_BYTES
        ) {
          stageImageFile(file);
        } else {
          toUpload.push(file);
        }
      }
      if (toUpload.length > 0) {
        await uploadMobileFiles(toUpload);
      }
    } catch (err) {
      console.warn("pickLocalFiles failed:", err);
    }
  }, [inputBlocked, stageImageFile, uploadMobileFiles]);

  const removePendingImage = useCallback((id: string) => {
    setPendingImages((prev) => prev.filter((img) => img.id !== id));
    setPendingImagePreviewIdx(null);
  }, []);

  /** Paste of external files/images (copied from the OS — Finder, browser,
   *  screenshot). IMAGES are staged as inline content blocks (base64 sent
   *  straight to the model — the model never sees a temp path). Non-image
   *  files keep the old flow: the renderer can't write files
   *  (contextIsolation), so each file's bytes go to main which materializes
   *  them under the OS temp dir; the returned path becomes a normal FILE tag
   *  — the same top-left card as an internally dragged file, and the agent
   *  reads the content itself. The card shows the ORIGINAL file name, not
   *  the random temp path. */
  const handlePasteFiles = useCallback((files: File[]) => {
    for (const file of files) {
      if (file.type.startsWith("image/")) {
        stageImageFile(file);
        continue;
      }
      if (file.size > PASTE_FILE_MAX_BYTES) {
        useToastStore.getState().push({
          kind: "warning",
          title: t("chat.toast.fileTooLarge"),
          body: t("chat.toast.tooLargeBody", { name: file.name }),
        });
        continue;
      }
      // Some clipboard sources (older image copies) yield an empty File.name —
      // fall back to a name derived from the MIME type so the temp path keeps
      // a meaningful extension (the agent's Read tool sniffs images from it).
      const name =
        file.name ||
        (file.type ? `pasted-${file.type.split("/").pop() || "file"}` : "pasted-file");
      void file
        .arrayBuffer()
        .then((buf) => toBase64(new Uint8Array(buf)))
        .then((bytes) => api.clipboardFile.save({ name, bytes }))
        .then((res) => {
          // Capture into a local const first: narrowing doesn't propagate
          // into the nested setTags updater closure.
          const path = res.ok && res.path ? res.path : null;
          if (path) {
            setTags((prev) => [...prev, makeFileTag(path, name)]);
          } else {
            console.warn("clipboardFile.save failed:", res.error);
          }
        })
        .catch((err) => {
          console.warn("paste external file failed:", err);
        });
    }
  }, [stageImageFile, t]);

  /** External file drop (dragged from the OS shell / another app into the
   *  composer). Images stage inline as base64 — same as OS paste — because
   *  both the chip preview and the send path consume bytes; the readBinary
   *  IPC the file-chip popover uses refuses paths outside known project
   *  roots, and an externally dropped image's original location usually is.
   *  Non-image files with a resolvable path become file-reference chips
   *  pointing at the ORIGINAL path (zero byte copying). Path-less files
   *  (web page drags, virtual items) fall into the paste pipeline. */
  const handleExternalDrop = useCallback(
    (files: File[]) => {
      const byPath: string[] = [];
      const pathless: File[] = [];
      for (const file of files) {
        const path = api.file.getPathForFile(file);
        if (!path) {
          pathless.push(file);
        } else if (isImageFilePath(path)) {
          stageImageFile(file);
        } else {
          byPath.push(path);
        }
      }
      if (byPath.length > 0) setTags((prev) => appendUniqueFileTags(prev, byPath));
      if (pathless.length > 0) handlePasteFiles(pathless);
    },
    [handlePasteFiles, stageImageFile],
  );

  // Scroll callback from LegendList: update the timeline's active dash and
  // jump-to-bottom button state.
  //
  // Active dash: the LAST user message whose item top sits at/above the
  // viewport top (+ACTIVE_DASH_LEAD slack). Positions come from the list's
  // own state — positionAtIndex returns measured offsets for rendered items
  // and size-based estimates for the rest, both in scroll-offset space and
  // monotonically increasing, so the first item past the boundary ends the
  // walk. The scroll offset itself is NOT stored: the old scrollTop/80
  // item-index estimate saturated after ~two screens in tall sessions and
  // pinned the highlight to the last user dash regardless of the viewport.
  const virtualScrollRafRef = useRef<number | null>(null);
  const resumeFollowTimerRef = useRef<number | null>(null);
  const activeUserIdRef = useRef<string | null>(null);
  const showJumpBottomRef = useRef(false);
  const outerScrollbarDraggingRef = useRef(false);
  const lastVirtualMetricsRef = useRef({ scroll: 0, contentLength: 0 });
  const clearResumeFollowTimer = useCallback(() => {
    if (resumeFollowTimerRef.current != null) {
      window.clearTimeout(resumeFollowTimerRef.current);
      resumeFollowTimerRef.current = null;
    }
  }, []);
  useEffect(() => {
    return () => {
      if (virtualScrollRafRef.current != null) {
        cancelAnimationFrame(virtualScrollRafRef.current);
        virtualScrollRafRef.current = null;
      }
      clearResumeFollowTimer();
    };
  }, [clearResumeFollowTimer]);
  useEffect(() => {
    clearResumeFollowTimer();
    outerScrollbarDraggingRef.current = false;
    lastVirtualMetricsRef.current = { scroll: 0, contentLength: 0 };
  }, [sessionId, clearResumeFollowTimer]);

  const handleVirtualScroll = useCallback(() => {
    if (virtualScrollRafRef.current != null) return;
    virtualScrollRafRef.current = requestAnimationFrame(() => {
      virtualScrollRafRef.current = null;
      const state = virtualListRef.current?.getState();
      if (!state) return;
      let active: string | null = null;
      for (const [id, idx] of userMsgToRenderIndex) {
        const pos = state.positionAtIndex(idx);
        if (Number.isFinite(pos) && pos <= state.scroll + ACTIVE_DASH_LEAD) active = id;
        else break;
      }
      if (activeUserIdRef.current !== active) {
        activeUserIdRef.current = active;
        setActiveUserId(active);
      }
      const prevM = lastVirtualMetricsRef.current;
      const scrolledUp = state.scroll < prevM.scroll - 2;
      const contentGrew = state.contentLength > prevM.contentLength;
      prevM.scroll = state.scroll;
      prevM.contentLength = state.contentLength;
      const distanceFromEnd = state.contentLength - state.scroll - state.scrollLength;
      const nextShowJump = distanceFromEnd >= NEAR_BOTTOM_THRESHOLD;
      if (nextShowJump) {
        const recentUserGesture =
          outerScrollbarDraggingRef.current ||
          scrolledUp ||
          performance.now() - lastUserScrollUpAtRef.current <= 500;
        if (userPausedFollowRef.current || recentUserGesture || !contentGrew) {
          clearResumeFollowTimer();
          setUserPausedFollowSync(true);
        }
      } else if (userPausedFollowRef.current && !outerScrollbarDraggingRef.current) {
        const elapsed = performance.now() - lastUserScrollUpAtRef.current;
        if (elapsed > 240) {
          clearResumeFollowTimer();
          setUserPausedFollowSync(false);
          if (sessionBusyRef.current && distanceFromEnd > 4) {
            void virtualListRef.current?.scrollToEnd({ animated: false });
          }
        } else if (resumeFollowTimerRef.current == null) {
          resumeFollowTimerRef.current = window.setTimeout(() => {
            resumeFollowTimerRef.current = null;
            if (!userPausedFollowRef.current) return;
            if (performance.now() - lastUserScrollUpAtRef.current <= 240) return;
            if (!recomputeNearBottom()) return;
            setUserPausedFollowSync(false);
            const curState = virtualListRef.current?.getState();
            const curDist = curState
              ? curState.contentLength - curState.scroll - curState.scrollLength
              : 0;
            if (sessionBusyRef.current && curDist > 4) {
              void virtualListRef.current?.scrollToEnd({ animated: false });
            }
          }, Math.ceil(240 - elapsed) + 16);
        }
      }
      if (showJumpBottomRef.current !== nextShowJump) {
        showJumpBottomRef.current = nextShowJump;
        setShowJumpBottom(nextShowJump);
      }
      // Near-top: load one page of older history. Cheap to call repeatedly —
      // the store dedupes concurrent fetches and short-circuits on hasMore=false.
      if (state.scroll < NEAR_TOP_THRESHOLD) {
        void loadOlderMessages(sessionId);
      }
    });
  }, [
    loadOlderMessages,
    sessionId,
    userMsgToRenderIndex,
    setUserPausedFollowSync,
    clearResumeFollowTimer,
    recomputeNearBottom,
  ]);

  // First-page history fetch in flight for this session (bucket still
  // undefined). Drives a skeleton in place of the empty-thread welcome so
  // switching threads doesn't flash the centered empty composer before the
  // persisted messages land.
  const historyLoading = useSessionStore(
    (s) => !s.messagesBySession[sessionId] && !!s.loadingMessagesBySession[sessionId],
  );

  // Whether the session has any messages yet. Computed early (before the
  // scroll effects below) because they reference it. A loading thread is
  // treated as non-empty so the composer stays docked at the bottom and the
  // message area keeps its flex-1 slot for the skeleton.
  const empty = messages.length === 0 && !historyLoading;

  // Detect upward user scroll intent (wheel / touch swipe) synchronously on the
  // stream container so bottom-anchoring releases on the very first gesture
  // without getting swallowed by LegendList's `maintainingScrollAtEnd` window.
  useEffect(() => {
    if (!isActive || empty) return;
    const root = streamAreaRef.current;
    if (!root) return;
    let touchStartY: number | null = null;
    const pauseIfScrollable = (target: EventTarget | null) => {
      if (userPausedFollowRef.current) return;
      const state = virtualListRef.current?.getState();
      if (!state || state.contentLength <= state.scrollLength + 4) return;
      if (hasInnerUpwardScroller(target, root)) return;
      clearResumeFollowTimer();
      lastUserScrollUpAtRef.current = performance.now();
      setUserPausedFollowSync(true);
    };
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY < 0) pauseIfScrollable(e.target);
    };
    const onTouchStart = (e: TouchEvent) => {
      touchStartY = e.touches[0]?.clientY ?? null;
    };
    const onTouchMove = (e: TouchEvent) => {
      if (touchStartY === null) return;
      const curY = e.touches[0]?.clientY ?? touchStartY;
      // Finger moving downward scrolls the viewport upward toward older history.
      if (curY - touchStartY > 10) {
        pauseIfScrollable(e.target);
        touchStartY = null;
      }
    };
    const onTouchEnd = () => {
      touchStartY = null;
    };
    let cleanupDrag: (() => void) | null = null;
    const onScrollbarDown = (clientX: number, target: EventTarget | null) => {
      if (outerScrollbarDraggingRef.current) return;
      if (!(target instanceof HTMLElement)) return;
      if (target.closest(".chat-process-viewport")) return;
      const oy = getComputedStyle(target).overflowY;
      if (oy !== "auto" && oy !== "scroll") return;
      if (target.scrollHeight <= target.clientHeight + 4) return;
      const rect = target.getBoundingClientRect();
      const onScrollbar =
        clientX >= rect.left + target.clientLeft + target.clientWidth ||
        clientX < rect.left + target.clientLeft;
      if (!onScrollbar) return;
      outerScrollbarDraggingRef.current = true;
      clearResumeFollowTimer();
      lastUserScrollUpAtRef.current = performance.now();
      setUserPausedFollowSync(true);
      const finishDrag = () => {
        cleanupDrag?.();
        cleanupDrag = null;
        if (!outerScrollbarDraggingRef.current) return;
        outerScrollbarDraggingRef.current = false;
        const curState = virtualListRef.current?.getState();
        const curDist = curState
          ? curState.contentLength - curState.scroll - curState.scrollLength
          : 0;
        if (curDist <= 16) {
          lastUserScrollUpAtRef.current = 0;
          setUserPausedFollowSync(false);
          if (sessionBusyRef.current && curDist > 4) {
            void virtualListRef.current?.scrollToEnd({ animated: false });
          }
        }
      };
      const onPointerMove = (ev: PointerEvent) => {
        if (ev.pointerType !== "touch" && (ev.buttons & 1) === 0) finishDrag();
      };
      window.addEventListener("pointerup", finishDrag, { capture: true, passive: true });
      window.addEventListener("pointercancel", finishDrag, { capture: true, passive: true });
      window.addEventListener("mouseup", finishDrag, { capture: true, passive: true });
      window.addEventListener("pointermove", onPointerMove, { capture: true, passive: true });
      window.addEventListener("blur", finishDrag, { passive: true });
      cleanupDrag = () => {
        window.removeEventListener("pointerup", finishDrag, true);
        window.removeEventListener("pointercancel", finishDrag, true);
        window.removeEventListener("mouseup", finishDrag, true);
        window.removeEventListener("pointermove", onPointerMove, true);
        window.removeEventListener("blur", finishDrag);
      };
    };
    const onPointerDown = (e: PointerEvent) => {
      if (e.pointerType !== "touch" && e.button !== 0) return;
      onScrollbarDown(e.clientX, e.target);
    };
    const onMouseDown = (e: MouseEvent) => {
      if (e.button !== 0) return;
      onScrollbarDown(e.clientX, e.target);
    };
    root.addEventListener("wheel", onWheel, { passive: true });
    root.addEventListener("touchstart", onTouchStart, { passive: true });
    root.addEventListener("touchmove", onTouchMove, { passive: true });
    root.addEventListener("touchend", onTouchEnd, { passive: true });
    root.addEventListener("pointerdown", onPointerDown, { passive: true });
    root.addEventListener("mousedown", onMouseDown, { passive: true });
    return () => {
      cleanupDrag?.();
      outerScrollbarDraggingRef.current = false;
      root.removeEventListener("wheel", onWheel);
      root.removeEventListener("touchstart", onTouchStart);
      root.removeEventListener("touchmove", onTouchMove);
      root.removeEventListener("touchend", onTouchEnd);
      root.removeEventListener("pointerdown", onPointerDown);
      root.removeEventListener("mousedown", onMouseDown);
    };
  }, [isActive, empty, setUserPausedFollowSync, clearResumeFollowTimer]);

  // Keep the jump-to-bottom button in sync when structural item count changes
  // or when the user paused bottom-following while a turn is streaming (avoids
  // registering a fresh rAF on every 60 Hz text delta when pinned at bottom).
  useEffect(() => {
    if (!isActive) return;
    if (empty) {
      if (showJumpBottomRef.current) {
        showJumpBottomRef.current = false;
        setShowJumpBottom(false);
      }
      return;
    }
    const sync = () => {
      const nextShow = !recomputeNearBottom();
      if (showJumpBottomRef.current !== nextShow) {
        showJumpBottomRef.current = nextShow;
        setShowJumpBottom(nextShow);
      }
    };
    const raf = requestAnimationFrame(sync);
    // While the user paused follow slightly above the bottom (< 80px), newly
    // streamed text grows contentLength without firing scroll events; check on
    // a calm 220ms cadence until the jump button surfaces.
    let timer: number | null = null;
    if (isRunning && userPausedFollow && !showJumpBottomRef.current) {
      timer = window.setInterval(sync, 220);
    }
    return () => {
      cancelAnimationFrame(raf);
      if (timer !== null) window.clearInterval(timer);
    };
  }, [isActive, empty, renderItems.length, isRunning, userPausedFollow, recomputeNearBottom]);

  const jumpToBottom = () => {
    clearResumeFollowTimer();
    lastUserScrollUpAtRef.current = 0;
    setUserPausedFollowSync(false);
    void virtualListRef.current?.scrollToEnd({ animated: true });
  };

  // "New content while scrolled away" count for the composer live bar's jump
  // badge: snapshot the render-item count the moment the user leaves the
  // bottom, diff against it while away, reset on return. Setting the baseline
  // in an effect (not during render) keeps the count stable as renderItems
  // rebuilds on every delta flush.
  const awayBaseRef = useRef<number | null>(null);
  useEffect(() => {
    if (!showJumpBottom) {
      awayBaseRef.current = null;
      return;
    }
    if (awayBaseRef.current === null) awayBaseRef.current = renderItems.length;
  }, [showJumpBottom, renderItems.length]);
  const newWhileAway =
    showJumpBottom && awayBaseRef.current !== null
      ? Math.max(0, renderItems.length - awayBaseRef.current)
      : 0;

  /** Normalize the staged images into the send allowlist (downscale / JPEG
   *  re-encode when oversized). Returns null (with a toast) when any image
   *  fails — the caller aborts the send and keeps the composer intact. */
  const preparePendingImages = useCallback(async (): Promise<PromptImage[] | undefined | null> => {
    if (pendingImages.length === 0) return undefined;
    const images: PromptImage[] = [];
    for (const img of pendingImages) {
      const res = await prepareImageForSend(img.dataUrl, img.name);
      if (!res.ok) {
        useToastStore.getState().push({
          kind: "warning",
          title: t("chat.toast.imageNotSent"),
          body: res.error,
        });
        return null;
      }
      images.push(res.image);
    }
    return images;
  }, [pendingImages, t]);


  const handleSend = async () => {
    // Serialize the editor: text has skill pills inlined as `/name` at their
    // positions; skillNames records which pills were embedded.
    const { text: editorText, skillNames: rawSkillNames } = editorRef.current?.serialize() ?? {
      text: valueRef.current.trim(),
      skillNames: [],
    };
    const text = editorText.trim();
    const skillNames = [...rawSkillNames];
    // If no pills were serialized but user typed a slash command at the start
    // (e.g. `/paper-stage-video ...`), auto-detect if it matches an installed skill.
    if (skillNames.length === 0 && text.startsWith("/")) {
      const match = text.match(/^\/([A-Za-z0-9_-]+)/);
      if (match && skills.some((s) => s.name === match[1])) {
        skillNames.push(match[1]);
      }
    }
    // Nothing to send if the editor, tag list, and staged images are all empty.
    if (!text && tags.length === 0 && pendingImages.length === 0) return;
    if (uploadingItems.length > 0) {
      useToastStore.getState().push({ kind: "info", title: t("chat.toast.uploadingWait") });
      return;
    }
    // Don't allow sending while a turn (or a backgrounded subagent from a
    // prior turn) is still in flight — the stop button is the only valid
    // action in that state. 自动编排拆解现在是会话内普通回合,running 旗标
    // 已覆盖,不再有单独的 decomposing 门控。
    if (sessionBusy) return;
    // 编排运行中:本会话不能输入和发送(自动结果整理会写回本会话)。
    if (orchBlocking) {
      useToastStore.getState().push({ kind: "info", title: t("orch.canvas.inputLocked") });
      return;
    }
    // Bot contact slash command: `/new` or `/clear` resets the underlying
    // provider context while preserving the scrollable chat stream with a
    // visual divider.
    if (tags.length === 0 && pendingImages.length === 0 && (text === "/new" || text === "/clear")) {
      const sess = useSessionStore.getState().getSessionById(sessionId);
      if (sess?.kind === "bot" && sess.botId) {
        editorRef.current?.clear();
        setComposerValue("", { flushDraftNow: true });
        try {
          await useBotStore.getState().resetBotContext(sess.botId, sessionId);
          useToastStore.getState().push({
            kind: "info",
            title: t("bots.contact.contextResetToast"),
          });
        } catch (err) {
          useToastStore.getState().push({
            kind: "error",
            title: t("bots.contact.contextResetFailed", { error: (err as Error).message }),
          });
        }
        return;
      }
    }
    // Compose the final prompt: editor text (with `/name` inline) + each tag's
    // content as a delimited block (see composePromptWithTags). An image-only
    // send yields an empty prompt (the images ARE the prompt).
    const prompt = composePromptWithTags(text, tags);
    if (!prompt && pendingImages.length === 0) {
      if (tags.some((tg) => tg.kind === "session")) {
        useToastStore.getState().push({
          kind: "info",
          title: t("chat.sessionRef.promptRequired"),
        });
        editorRef.current?.focus();
      } else if (tags.some((tg) => tg.kind === "webhookNotify")) {
        useToastStore.getState().push({
          kind: "info",
          title: t("chatStream.webhook.promptRequired"),
        });
        editorRef.current?.focus();
      }
      return;
    }
    // ── 定时任务拦截(v2「任务即会话」)──
    // chip 里配置了触发规则的发送 → 创建任务会话(当前会话留回执消息),
    // 不进本会话的普通回合。文件 tag → @path 引用,技能 → skills allowlist。
    const pendingSched = useSessionStore.getState().taskScheduleBySession[sessionId];
    if (pendingSched) {
      const st = useSessionStore.getState();
      const parent = st.getSessionById(sessionId);
      if (!parent) return;
      const title =
        (text.trim().slice(0, 40) + (text.trim().length > 40 ? "…" : "")) ||
        t("automation.formUntitled");
      const notifyTags = tags.filter((tg) => tg.kind === "webhookNotify");
      const notifyChannelIds = notifyTags.some((tg) => !tg.webhookNotifyMeta?.channelId)
        ? []
        : Array.from(
            new Set(
              notifyTags
                .map((tg) => tg.webhookNotifyMeta?.channelId)
                .filter((id): id is string => typeof id === "string" && id.length > 0),
            ),
          );
      const automation = await st.createScheduledTask({
        projectId: parent.projectId,
        parentSessionId: sessionId,
        title,
        prompt,
        skillNames,
        filePaths: tags
          .filter((tg) => tg.kind === "file" && tg.filePath)
          .map((tg) => tg.filePath as string),
        pluginRefs: tags
          .filter((tg) => tg.kind === "pluginMention" && tg.pluginMentionMeta)
          .map((tg) => {
            const m = tg.pluginMentionMeta!;
            return {
              mode: "item" as const,
              pluginKey: m.pluginKey,
              pluginId: m.pluginKey.split(".").slice(1).join(".") || m.pluginKey,
              mentionId: m.mentionId,
              itemId: m.itemId,
              prefix: m.prefix,
              label: m.label,
            };
          }),
        providerId: st.providerId,
        model: st.model,
        customModelId: st.customModelId,
        antigravityAccountId: parent.antigravityAccountId ?? st.antigravityActiveAccountId ?? null,
        effort: st.effort,
        permissionMode: st.permissionMode,
        schedule: pendingSched,
        enabled: true,
        keepRuns: 20,
        ...(notifyTags.length > 0
          ? {
              webhookConfig: {
                enabled: true,
                channelIds: notifyChannelIds,
                onStatus: "all" as const,
              },
            }
          : {}),
      });
      if (automation) {
        editorRef.current?.clear();
        setComposerValue("", { flushDraftNow: true });
        setTags([]);
        setPendingImages([]);
        setOpenTagId(null);
        setAnchorRect(null);
        st.setTaskSchedule(sessionId, null);
      }
      return;
    }
    // Normalize the staged images into the send allowlist (downscale / JPEG
    // re-encode when oversized). A failed image aborts the send and keeps the
    // composer intact — the toast explains which one and why.
    const images = await preparePendingImages();
    if (images === null) return;
    // Resolve any attached plugin `@<prefix>` mentions before sending so we
    // can warn the user clearly if a plugin worker fails or times out instead
    // of silently dropping context (HOST_SPEC §3.2).
    let tagsForSend = tags;
    const pluginMentionTags = tags.filter(
      (tg) => tg.kind === "pluginMention" && tg.pluginMentionMeta,
    );
    if (pluginMentionTags.length > 0 && isElectron) {
      const resolvedMap = new Map<string, ContentTag["pluginMentionMeta"]>();
      const failedLabels: string[] = [];
      await Promise.all(
        pluginMentionTags.map(async (tg) => {
          const meta = tg.pluginMentionMeta!;
          try {
            const res = await api.pluginApps.resolveMention({
              pluginKey: meta.pluginKey,
              mentionId: meta.mentionId,
              itemId: meta.itemId,
            });
            if (res.ok && res.result) {
              resolvedMap.set(tg.id, {
                ...meta,
                contextText: res.result.contextText,
                summary: res.result.summary,
                suggestedTools: res.result.suggestedTools,
              });
            } else {
              failedLabels.push(`@${meta.prefix}:${meta.label}`);
            }
          } catch {
            failedLabels.push(`@${meta.prefix}:${meta.label}`);
          }
        }),
      );
      if (failedLabels.length > 0) {
        const proceed = window.confirm(
          t("chat.pluginMention.resolveFailedConfirm", {
            items: failedLabels.join(", "),
          }),
        );
        if (!proceed) return;
      }
      tagsForSend = tags.map((tg) => {
        const updatedMeta = resolvedMap.get(tg.id);
        return updatedMeta ? { ...tg, pluginMentionMeta: updatedMeta } : tg;
      });
    }
    // Forward the tags as attachments so the sent user message keeps the
    // same chip-card presentation in the stream as it had in the composer.
    const attachments = composeSendAttachments(tagsForSend);
    // Clear the composer only when the prompt was actually accepted into the
    // stream. A blocked send (e.g. the "尚未配置模型" dialog raised inside
    // sendPrompt) must leave the typed text + tags intact so nothing is lost
    // while the user goes to configure a model.
    const { prompt: promptToSend, displayText: displayTextToSend } = formatBuiltInSlashSend(
      text,
      prompt,
      attachments.length > 0,
    );
    const sent = await sendPrompt(
      promptToSend,
      attachments.length > 0 ? attachments : undefined,
      displayTextToSend,
      skillNames.length > 0 ? skillNames : undefined,
      images,
      undefined,
      sessionId,
    );
    if (!sent) return;
    lastUserScrollUpAtRef.current = 0;
    setUserPausedFollowSync(false);
    editorRef.current?.clear();
    setComposerValue("", { flushDraftNow: true });
    setTags([]);
    setPendingImages([]);
    setOpenTagId(null);
    setAnchorRect(null);
    setSendLaunching(true);
  };

  /** Queue the typed prompt while a turn is running, instead of sending it.
   *  Mirrors handleSend's payload assembly (prompt + attachments + displayText
   *  + images) so a drained queue item flows through the normal sendPrompt
   *  path and the user message looks identical to a live send. No-op when not
   *  busy. */
  const handleEnqueue = async () => {
    const { text: editorText, skillNames: rawSkillNames } = editorRef.current?.serialize() ?? {
      text: valueRef.current.trim(),
      skillNames: [],
    };
    const text = editorText.trim();
    const skillNames = [...rawSkillNames];
    if (skillNames.length === 0 && text.startsWith("/")) {
      const match = text.match(/^\/([A-Za-z0-9_-]+)/);
      if (match && skills.some((s) => s.name === match[1])) {
        skillNames.push(match[1]);
      }
    }
    if (!text && tags.length === 0 && pendingImages.length === 0) return;
    if (uploadingItems.length > 0) {
      useToastStore.getState().push({ kind: "info", title: t("chat.toast.uploadingWait") });
      return;
    }
    // Only meaningful while busy — when idle, Enter/click routes to handleSend.
    if (!sessionBusy) return;
    // 编排运行中:队列也不收(与 handleSend 的锁一致)。
    if (orchBlocking) {
      useToastStore.getState().push({ kind: "info", title: t("orch.canvas.inputLocked") });
      return;
    }
    const prompt = composePromptWithTags(text, tags);
    if (!prompt && pendingImages.length === 0) {
      if (tags.some((tg) => tg.kind === "session")) {
        useToastStore.getState().push({
          kind: "info",
          title: t("chat.sessionRef.promptRequired"),
        });
        editorRef.current?.focus();
      } else if (tags.some((tg) => tg.kind === "webhookNotify")) {
        useToastStore.getState().push({
          kind: "info",
          title: t("chatStream.webhook.promptRequired"),
        });
        editorRef.current?.focus();
      }
      return;
    }
    // Downsize the images NOW (not at drain time) so the queue holds only
    // sendable payloads.
    const images = await preparePendingImages();
    if (images === null) return;
    const attachments = composeSendAttachments(tags);
    const { prompt: enqueuePromptText, displayText: enqueueDisplayOverride } = formatBuiltInSlashSend(
      text,
      prompt,
      attachments.length > 0,
    );
    enqueuePrompt(sessionId, {
      prompt: enqueuePromptText,
      displayText: enqueueDisplayOverride ?? text,
      attachments: attachments.length > 0 ? attachments : undefined,
      skillNames: skillNames.length > 0 ? skillNames : undefined,
      images: images ?? undefined,
    });
    editorRef.current?.clear();
    setComposerValue("", { flushDraftNow: true });
    setTags([]);
    setPendingImages([]);
    setOpenTagId(null);
    setAnchorRect(null);
    setSendLaunching(true);
  };

  /** Fill the composer with a restored message/prompt (text, attachment tags,
   *  and staged images), replacing any current draft and focusing the editor. */
  const applyDraftToComposer = useCallback(
    (draft: {
      idPrefix: string;
      text: string;
      attachments?: PromptAttachment[];
      images?: { data: string; mimeType: string }[];
    }) => {
      setRecallActive(false);
      setHistoryIndex(-1);
      setPickerKind(null);
      recallFillRef.current = false;
      editorRef.current?.setText(draft.text);
      setComposerValue(draft.text, { flushDraftNow: true });
      if (draft.attachments && draft.attachments.length > 0) {
        const restored: ContentTag[] = draft.attachments.map((a, i) =>
          a.attachmentKind === "session" && a.referencedSessionId
            ? {
                id: `${draft.idPrefix}-${i}`,
                kind: "session",
                preview: a.preview,
                content: a.content,
                sessionMeta: {
                  sessionId: a.referencedSessionId,
                  title: a.content || a.preview,
                  providerId: a.referencedProviderId ?? "claude-sdk",
                  projectId: "",
                  ...(a.untilMessageId ? { untilMessageId: a.untilMessageId } : {}),
                },
              }
            : a.attachmentKind === "pluginMention" && a.pluginMention
              ? {
                  id: `${draft.idPrefix}-${i}`,
                  kind: "pluginMention",
                  preview: a.preview,
                  content: a.content,
                  pluginMentionMeta: a.pluginMention,
                }
              : a.attachmentKind === "project" && a.referencedProjectId
                ? {
                    id: `${draft.idPrefix}-${i}`,
                    kind: "project",
                    preview: a.preview,
                    content: a.content,
                    projectMeta: {
                      projectId: a.referencedProjectId,
                      name: a.referencedProjectName || a.preview.replace(/^@/, ""),
                    },
                  }
              : a.attachmentKind === "bot" && a.referencedBotId
                ? {
                    id: `${draft.idPrefix}-${i}`,
                    kind: "bot",
                    preview: a.preview,
                    content: a.content,
                    botMeta: {
                      botId: a.referencedBotId,
                      name: a.referencedBotName || a.preview.replace(/^@/, ""),
                      ...(a.referencedBotSlug ? { slug: a.referencedBotSlug } : {}),
                    },
                  }
              : a.attachmentKind === "webhookNotify"
                ? {
                    id: `${draft.idPrefix}-${i}`,
                    kind: "webhookNotify",
                    preview: a.preview,
                    content: a.content,
                    webhookNotifyMeta: a.webhookNotifyChannelId
                      ? {
                          channelId: a.webhookNotifyChannelId,
                          channelName: a.webhookNotifyChannelName,
                        }
                      : {},
                  }
                : {
                  id: `${draft.idPrefix}-${i}`,
                  kind: a.attachmentKind === "file" ? "file" : "paste",
                  preview: a.preview,
                  content: a.content,
                  filePath: a.filePath,
                },
        );
        setTags(restored);
      } else {
        setTags([]);
      }
      setPendingImages(
        draft.images && draft.images.length > 0
          ? draft.images.map((img, i) => ({
              id: `${draft.idPrefix}-img-${i}`,
              name: t("chat.imageN", { n: i + 1 }),
              dataUrl: `data:${img.mimeType};base64,${img.data}`,
            }))
          : [],
      );
      requestAnimationFrame(() => editorRef.current?.focus());
    },
    [t, setComposerValue],
  );

  /** Restore a queued prompt back into the composer for editing: fill the
   *  editor with its displayText, rebuild attachment tags from its stored
   *  attachments and staged-image chips from its stored images, then remove
   *  it from the queue. Skill pills (/commands) can't be restored (only their
   *  plain text survives in displayText), so the user re-types those — same
   *  constraint as editAndResendMessage. */
  const handleEditQueuedPrompt = (item: QueuedPrompt) => {
    applyDraftToComposer({
      idPrefix: `reedit-${item.id}`,
      text: item.displayText,
      attachments: item.attachments,
      images: item.images,
    });
    removeQueuedPrompt(sessionId, item.id);
    setExpandedQueueId(null);
  };

  /** Drop the dragged queue item onto `targetId`: removes it from its old
   *  position and inserts it at the target's slot (target shifts down).
   *  No-op if the target is the item itself. */
  const handleQueueReorder = (targetId: string) => {
    const draggedId = draggedQueueId;
    setDraggedQueueId(null);
    setDragOverQueueId(null);
    if (!draggedId || draggedId === targetId) return;
    const next = queue.map((q) => q.id);
    const from = next.indexOf(draggedId);
    if (from < 0) return;
    next.splice(from, 1);
    const to = next.indexOf(targetId);
    if (to < 0) next.push(draggedId);
    else next.splice(to, 0, draggedId);
    reorderPromptQueue(sessionId, next);
  };

  const shouldPromotePaste = useCallback(
    (text: string) => !pastePlainText && shouldPromoteToTag(text, pasteTagThresholdChars),
    [pastePlainText, pasteTagThresholdChars],
  );

  /** Enter handler wired into the editor: stops dictation when listening,
   *  sends when idle, enqueues when busy.
   *  Shift+Enter inserts a newline and never reaches here (handled by Tiptap). */
  const handleEnter = () => {
    if (sessionBusy) handleEnqueue();
    else handleSend();
  };
  const handleEnterRef = useRef(handleEnter);
  handleEnterRef.current = handleEnter;
  const stableHandleEnter = useCallback(() => handleEnterRef.current(), []);
  // Captured once per session so debounced draft updates never churn the
  // memoized ComposerEditor's `initialContent` prop.
  const initialEditorContent = useMemo(
    () => useSessionStore.getState().composerDraftBySession[sessionId]?.html || valueRef.current,
    [sessionId],
  );

  /** Submit an inline-edited user message. Reconstructs the full prompt from
   *  the edited text + the attachment blocks the user KEPT in the editor
   *  (hover × in edit mode drops a card) + the images the user kept, then
   *  calls editAndResendMessage which truncates the session history at the
   *  edited message and resends. */
  const handleEditSubmit = useCallback(async (
    msg: ChatMessage,
    newText: string,
    images: PromptImage[],
    attBlocks: Extract<Block, { kind: "attachment" }>[],
  ) => {
    const text = newText.trim();
    if (!text) return;
    setEditingMessageId(null);
    // Re-inline the surviving attachment blocks so composePromptWithTags can
    // fold them back into the prompt.
    const tags: ContentTag[] = attBlocks.map((ab, i) =>
      ab.attachmentKind === "session" && ab.referencedSessionId
        ? {
            id: `edit-tag-${i}`,
            kind: "session",
            preview: ab.preview,
            content: ab.content,
            sessionMeta: {
              sessionId: ab.referencedSessionId,
              title: ab.content || ab.preview,
              providerId: ab.referencedProviderId ?? "claude-sdk",
              projectId: "",
              ...(ab.untilMessageId ? { untilMessageId: ab.untilMessageId } : {}),
            },
          }
        : ab.attachmentKind === "pluginMention" && ab.pluginMention
          ? {
              id: `edit-tag-${i}`,
              kind: "pluginMention",
              preview: ab.preview,
              content: ab.content,
              pluginMentionMeta: ab.pluginMention,
            }
          : ab.attachmentKind === "project" && ab.referencedProjectId
            ? {
                id: `edit-tag-${i}`,
                kind: "project",
                preview: ab.preview,
                content: ab.content,
                projectMeta: {
                  projectId: ab.referencedProjectId,
                  name: ab.referencedProjectName || ab.preview.replace(/^@/, ""),
                },
              }
          : ab.attachmentKind === "bot" && ab.referencedBotId
            ? {
                id: `edit-tag-${i}`,
                kind: "bot",
                preview: ab.preview,
                content: ab.content,
                botMeta: {
                  botId: ab.referencedBotId,
                  name: ab.referencedBotName || ab.preview.replace(/^@/, ""),
                  ...(ab.referencedBotSlug ? { slug: ab.referencedBotSlug } : {}),
                },
              }
          : ab.attachmentKind === "webhookNotify"
            ? {
                id: `edit-tag-${i}`,
                kind: "webhookNotify",
                preview: ab.preview,
                content: ab.content,
                webhookNotifyMeta: ab.webhookNotifyChannelId
                  ? {
                      channelId: ab.webhookNotifyChannelId,
                      channelName: ab.webhookNotifyChannelName,
                    }
                  : {},
              }
            : {
              id: `edit-tag-${i}`,
              // "quote" (side-chat reference) re-inlines as a paste block — only
              // the composer's ContentTag has no quote kind; the persisted record
              // keeps it for display.
              kind: ab.attachmentKind === "file" ? "file" : "paste",
              preview: ab.preview,
              content: ab.content,
              filePath: ab.filePath,
            },
    );
    const prompt = composePromptWithTags(text, tags);
    const attachments = composeSendAttachments(tags);
    // Preserve the original message's skill pills (if any) so the edited
    // message keeps rendering them as inline pills after resend. The text
    // editor only edits prose; skills survive as /name text + this list.
    const textBlock = msg.blocks.find((b) => b.kind === "text");
    const skillsUsed = textBlock?.skillNames;
    void editAndResendMessage(
      sessionId,
      msg.id,
      prompt,
      attachments.length > 0 ? attachments : undefined,
      attachments.length > 0 ? text : undefined,
      skillsUsed,
      images,
    );
  }, [editAndResendMessage, sessionId]);

  // On opening a session, jump to the bottom (or target message) so the desired exchange is in view
  // (the keyed remount above starts the list scrolled to the top). This fires
  // once per mount (or when targetMessageId changes): it waits for messages to load, then scrolls and latches
  // `initialScrollDoneRef` so subsequent streaming appends don't yank the view
  // back down if the user has scrolled up to read history.
  //
  // In multi-mount (tabs) mode this pane may mount while hidden — defer the
  // scroll until it becomes the active (visible) pane, otherwise the rAF runs
  // against a display:none list and the scroll is lost (or wrong).
  useEffect(() => {
    if (empty || !isActive) return;
    if (targetMessageId) {
      let raf1 = 0;
      let raf2 = 0;
      raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => {
          scrollToMessageTop(targetMessageId);
          initialScrollDoneRef.current = true;
        });
      });
      return () => {
        cancelAnimationFrame(raf1);
        cancelAnimationFrame(raf2);
      };
    }
    if (initialScrollDoneRef.current) return;
    // `initialScrollAtEnd={!targetMessageId}` asks LegendList to bootstrap
    // directly at the bottom on mount/first data arrival (no top-to-bottom
    // double-mount jump). Keep only a bounded fallback nudge for cases where
    // the pane mounted while hidden (viewport height 0) and hadn't settled near
    // the end yet.
    let raf1 = 0;
    let raf2 = 0;
    raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        const ref = virtualListRef.current;
        if (ref && !userPausedFollowRef.current) {
          const st = ref.getState();
          if (
            st.contentLength > 0 &&
            st.scrollLength > 0 &&
            st.contentLength - st.scroll - st.scrollLength > NEAR_BOTTOM_THRESHOLD
          ) {
            ref.scrollToEnd({ animated: false });
          }
        }
        initialScrollDoneRef.current = true;
      });
    });
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
    };
  }, [empty, isActive, targetMessageId, scrollToMessageTop]);

  // When a running turn finishes (isRunning flips true → false), settle gently
  // at the bottom ONLY if the user was actively following along and no TurnPanel
  // fold animation (`settleScrollTimer`) already owns the post-fold glide.
  // Never yank the scroll bar back down when the user scrolled up to read.
  const wasRunningRef = useRef(false);
  useEffect(() => {
    if (!isActive) return;
    const wasRunning = wasRunningRef.current;
    wasRunningRef.current = isRunning;
    if (!wasRunning || isRunning) return;
    if (userPausedFollowRef.current || !recomputeNearBottom()) return;
    let raf1 = 0;
    let raf2 = 0;
    raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        if (
          userPausedFollowRef.current ||
          settleScrollTimer.current !== null ||
          !recomputeNearBottom()
        ) {
          return;
        }
        virtualListRef.current?.scrollToEnd({ animated: false });
      });
    });
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
    };
  }, [isRunning, isActive, recomputeNearBottom]);

  // The id of the last user message in this session. Providers WITHOUT
  // conversation-revision capability only allow editing THIS message — their
  // edit-resend truncates the GUI tail but can't rewind the provider's own
  // session history to an arbitrary point. Revision-capable providers
  // (claude-sdk) allow editing/retracting ANY user message: main rewrites
  // the provider transcript itself, so the fork happens at the true point.
  const lastUserMessageId =
    userMessages.length > 0 ? userMessages[userMessages.length - 1].id : null;

  /** 运行中台账的过程明细开关（2026-09-30 机制；2026-11-17 定准默认值）：
   *  台头是按钮开关，点击在「全量流 / 收拢」间切换（机制见 AGENTS.md「运行中
   *  过程默认收拢」）。**默认展开**——2026-11-17 用户实测拍板：运行中过程流要
   *  照常铺开，要收的只是流内的操作组胶囊（MultiBatchToolGroup，默认一行摘要）；
   *  本层若默认收拢 = 整个过程区只剩台头一行，不是期望行为（曾按 09-30 的
   *  旧注释误改为 false，当天即回滚）。每个新回合（isRunning false→true 边沿）
   *  重置回展开。pane 级状态即可：tabs 模式 pane 常驻保活，单槽模式切会话
   *  重挂载 → 回到默认展开。 */
  // Bot contact chats keep thinking & internal tool steps collapsed by default
  // (like a clean IM teammate chat); ordinary coding sessions & Workers keep
  // live progress expanded by default.
  const [liveProcessOpen, setLiveProcessOpen] = useState(!isBotContact);
  const [liveProcessFullHeight, setLiveProcessFullHeight] = useState(false);
  const [liveProcessOverflowing, setLiveProcessOverflowing] = useState(false);
  useEffect(() => {
    if (isRunning) {
      setLiveProcessOpen(!isBotContact);
      setLiveProcessFullHeight(false);
      setLiveProcessOverflowing(false);
    }
  }, [isRunning, isBotContact]);

  /** One rendered row of the live segment — the element the list would have
   *  rendered for that item, with the per-row horizontal resolution stripped
   *  (the outer `px-[var(--chat-gutter)]` moves to the wrapper instead). */
  type SegmentRow = {
    key: string;
    node: React.ReactNode;
    /** 尾随展示/回复行标记：不含折叠过程块（思考/普通工具卡）的纯展示行，
     *  在最后一个过程步骤之后直接渲染于限高过程框下方，避免流式过 160 字时
     *  跨容器卸载重挂引发的闪跳。 */
    trailingEligible?: boolean;
    /** Lightweight content signature for ProcessViewport auto-follow (only
     *  consumed for rows that actually stay inside the process viewport). */
    followSig: string | number;
  };

  const handleOpenPlan = useCallback(
    (plan: string) => openPlanDrawer(sessionId, plan),
    [openPlanDrawer, sessionId],
  );
  const handleStartEdit = useCallback((m: ChatMessage) => setEditingMessageId(m.id), []);
  const handleCancelEdit = useCallback(() => setEditingMessageId(null), []);
  const handleRetract = useCallback((m: ChatMessage) => setRetractTarget(m), []);
  const handleFork = useCallback((m: ChatMessage) => setForkTarget({ messageId: m.id }), []);

  /** Wrap the live segment's rows in the `.chat-turn` root (the structural
   *  turn marker shared with the completed shape). Returns null when the list
   *  holds no live-segment rows. */
  const wrapLiveSpine = useCallback((items: RenderItem[], keyPrefix: string) => {
    let start = -1;
    let end = -1;
    for (let i = 0; i < items.length; i++) {
      if (items[i].kind === "liveSpineStart") start = i;
      else if (items[i].kind === "liveSpineEnd") end = i;
      if (start >= 0 && end >= 0) break;
    }
    if (start < 0 || end <= start) return null;

    // 全程卡内（2026-09-11）后支架覆盖回合全部行，流式尾必然落在支架内——
    // 本段绘制唯一的光标。保留反向扫描作为防御：万一未来再引入支架外的行，
    // 那行经自己的 MessageRow 画光标，两边都画就是正文末尾的两枚闪烁光标。
    let lastRenderableIdx = -1;
    for (let i = items.length - 1; i >= 0; i--) {
      const k = items[i].kind;
      if (k === "single" || k === "opsGroup" || k === "editRun" || k === "readRun" || k === "bashRun" || k === "toolRun") {
        lastRenderableIdx = i;
        break;
      }
    }
    const tailInsideSegment = lastRenderableIdx > start && lastRenderableIdx < end;

    const rows: SegmentRow[] = [];
    // 收拢态行集（liveProcessOpen=false 时 inner 改画这份）：过程行（ops 卡、
    // 纯思考行）整体缺席，行内的展示内容（ops 卡的 leading 叙述、消息里的
    // 展示块子集）单独成行。与 rows 同序，key 稳定——切换展开/收拢时 React
    // 按 key 复用，已挂载的展示行不重挂。
    const compactRows: SegmentRow[] = [];
    // 台头要用：回合起点（走时基准）、当前执行中的工具（实时操作）、步数。
    // The head reads the WHOLE spine — not just the folded runs: since
    // thinking / Read / Write / Edit render as their own rows (2026-09-11),
    // counting only the runs would drop those steps from "N 步" and hide a
    // currently-running Read/Edit from the live operation ticker.
    let turnMeta: TurnMeta | undefined;
    const liveLedgerBlocks: Block[] = [];
    // 回合元数据在支架起点的哨兵上，而下面的收集循环从 start+1 起步——永远
    // 扫不到它（循环内那个 liveSpineStart 分支是死代码，只为防御嵌套）。思考/
    // 叙述型开场消息以 single 行落地（2026-09-11），回合还没产生 opsGroup 行时
    // 台头就会退回 `now` 计时并丢掉模型徽标，和正文行 stat 的真实起点拼成
    // "两行回合栏、两个时钟"。这里直接读哨兵。
    const spineOpener = items[start];
    if (spineOpener.kind === "liveSpineStart" && spineOpener.turnMeta) {
      turnMeta = spineOpener.turnMeta;
    }
    for (let i = start + 1; i < end; i++) {
      const it = items[i];
      if (it.kind === "liveSpineStart") {
        // 防御：正常分区一个回合只有一副支架，不会在支架内再遇到起点哨兵。
        if (it.turnMeta) turnMeta = it.turnMeta;
        continue;
      }
      if (it.kind === "liveSpineEnd") continue;
      if (it.kind === "opsGroup") {
        if (it.turnMeta) turnMeta = it.turnMeta;
        liveLedgerBlocks.push(...it.blocks);
        let hasFollowingText = false;
        // 本组之后是否还有正文行/ops 行：没有 → 本组持有回合的收尾块，末块是
        // 流式中的思考时，其卡片要显示 loading（thinkingActive）。
        let laterRowExists = false;
        for (let j = i + 1; j < end; j++) {
          const nextItem = items[j];
          if (nextItem.kind === "single" || nextItem.kind === "opsGroup" || nextItem.kind === "editRun" || nextItem.kind === "readRun" || nextItem.kind === "bashRun" || nextItem.kind === "toolRun") {
            laterRowExists = true;
          }
          if (
            nextItem.kind === "single" &&
            nextItem.msg.blocks.some((b) => b.kind === "text" && b.text.trim().length > 0)
          ) {
            hasFollowingText = true;
          }
          if (
            nextItem.kind === "opsGroup" &&
            nextItem.leading?.some((b) => b.kind === "text" && b.text.trim().length > 0)
          ) {
            hasFollowingText = true;
          }
        }
        const tailBlock = it.blocks[it.blocks.length - 1];
        const thinkingActive = !laterRowExists && tailBlock?.kind === "thinking";
        const opsSig =
          tailBlock?.kind === "thinking"
            ? tailBlock.text.length
            : tailBlock?.kind === "tool_use"
              ? `${it.blocks.length}:${tailBlock.status}`
              : it.blocks.length;
        rows.push({
          key: `ops:${it.liveKey ?? it.anchorId}`,
          followSig: opsSig,
          node: (
            // No stat row here: the ledger HEAD already carries this turn's
            // summary (model · clock · duration · current op · step count).
            // Rendering it again as the body's first row duplicated the whole
            // line — the "两行汇总信息" bug.
            //
            // 行间距归内容自己（2026-09-11）：动画壳 .chat-enter 不再带
            // margin——否则壳和行内容各带一份，间距会随行形态变化（文本行被
            // MessageRow 的 margin 吃掉、批次行只剩壳那一份）。批次行的外壳
            // 没有自己的上边距，就在这里补上，与文本行同档（块间距）。
            <div className="mt-[var(--chat-block-gap)]">
              {it.leading && it.leading.length > 0 && (
                <RenderErrorBoundary>
                  <MessageBlocks
                    blocks={it.leading}
                    beforeMap={beforeMap}
                    onOpenPlan={handleOpenPlan}
                    projectPath={projectPath}
                  />
                </RenderErrorBoundary>
              )}
              <RenderErrorBoundary>
                <BatchToolGroup
                  blocks={it.blocks}
                  turnActive
                  hasFollowingText={hasFollowingText}
                  thinkingActive={thinkingActive}
                  projectPath={projectPath}
                />
              </RenderErrorBoundary>
            </div>
          ),
        });
        // 收拢态：ops 卡整卡隐藏；被它吸收的 leading 展示块（叙述行）仍可见，
        // 单独成行（同一 MessageBlocks 渲染，只是没有卡）。
        if (it.leading && it.leading.length > 0) {
          compactRows.push({
            key: `ops:${it.liveKey ?? it.anchorId}:lead`,
            followSig: it.leading.length,
            node: (
              <div className="mt-[var(--chat-block-gap)]">
                <RenderErrorBoundary>
                  <MessageBlocks
                    blocks={it.leading}
                    beforeMap={beforeMap}
                    onOpenPlan={handleOpenPlan}
                    projectPath={projectPath}
                  />
                </RenderErrorBoundary>
              </div>
            ),
          });
        }
      } else if (it.kind === "editRun" || it.kind === "readRun" || it.kind === "bashRun" || it.kind === "toolRun") {
        // 同文件编辑/读取/命令/同类工具组行：与 ops 卡同档的上边距；块照常喂给台头
        // （实时操作 ticker / N 步依赖 liveLedgerBlocks）。收拢态整行隐藏——
        // 与单张过程工具卡的 isProcessCollapsibleBlock 行为一致。
        liveLedgerBlocks.push(...it.blocks);
        const keyPrefix =
          it.kind === "editRun" ? "edit" :
          it.kind === "readRun" ? "read" :
          it.kind === "bashRun" ? "bash" :
          "tool";
        const lastRunBlock = it.blocks[it.blocks.length - 1];
        rows.push({
          key: it.liveKey ?? `${keyPrefix}:${it.anchorId}`,
          followSig: `${it.blocks.length}:${lastRunBlock?.status ?? ""}`,
          node: (
            <div className="mt-[var(--chat-block-gap)]">
              <RenderErrorBoundary>
                {it.kind === "editRun" ? (
                  <EditRunRow blocks={it.blocks} beforeMap={beforeMap} live projectPath={projectPath} />
                ) : it.kind === "readRun" ? (
                  <ReadRunRow blocks={it.blocks} live projectPath={projectPath} />
                ) : it.kind === "bashRun" ? (
                  <BashRunRow blocks={it.blocks} live />
                ) : (
                  <ToolRunRow blocks={it.blocks} live projectPath={projectPath} />
                )}
              </RenderErrorBoundary>
            </div>
          ),
        });
      } else if (it.kind === "single") {
        // 兜底：哨兵没带元数据时取正文首行消息自带的（同一回合的 opener），
        // 保证台头的模型徽标与走时基准永远正确。
        if (!turnMeta && it.msg.turnMeta) turnMeta = it.msg.turnMeta;
        liveLedgerBlocks.push(...it.msg.blocks);
        const rowKey = `msg:${it.liveKey ?? it.msg.id}`;
        const rowNode = (
          // 台账台头已承载本回合的汇总（模型 · 时钟 · 走时 · 实时操作），
          // 正文行不再渲染自己的 stat 行——否则同一回合出现两行回合栏。
          // tightTop 恒真：卡内文本行也用块间距，与批次行同档（上边距由
          // MessageRow 自己给，动画壳不再带 margin）。
          <MessageRow
            msg={it.msg}
            liveTurn
            tightTop
            beforeMap={beforeMap}
            hideTurnStat
            projectPath={projectPath}
          />
        );
        const hasCollapsible = it.msg.blocks.some(isProcessCollapsibleBlock);
        const lastMsgBlock = it.msg.blocks[it.msg.blocks.length - 1];
        const msgSig =
          lastMsgBlock?.kind === "thinking" || lastMsgBlock?.kind === "text"
            ? `${it.msg.blocks.length}:${lastMsgBlock.text.length}`
            : lastMsgBlock?.kind === "tool_use"
              ? `${it.msg.blocks.length}:${lastMsgBlock.status}`
              : it.msg.blocks.length;
        // Pure display rows trailing after the last process step render
        // directly below the bounded process viewport from the first character
        // so streaming prose never unmounts/remounts mid-sentence across the
        // container boundary.
        const trailingEligible = !hasCollapsible;
        rows.push({ key: rowKey, node: rowNode, trailingEligible, followSig: msgSig });
        // 收拢态：思考行与普通工具卡隐藏，展示块（叙述/回复/计划/改动文件/
        // 问询与计划审批/子代理派发）单独成行。无过程块的消息直接复用展开态
        // 行（同一 node，不重挂）；全过程块的消息整行缺席。
        if (!liveProcessOpen) {
          const kept = it.msg.blocks.filter((b) => !isProcessCollapsibleBlock(b));
          if (kept.length === it.msg.blocks.length) {
            compactRows.push({ key: rowKey, node: rowNode, followSig: msgSig });
          } else if (kept.length > 0) {
            compactRows.push({
              key: rowKey,
              followSig: kept.length,
              node: (
                <MessageRow
                  msg={{ ...it.msg, blocks: kept }}
                  liveTurn
                  tightTop
                  beforeMap={beforeMap}
                  hideTurnStat
                  projectPath={projectPath}
                />
              ),
            });
          }
        }
      }
    }

    const hasProcessContent = liveLedgerBlocks.some(isProcessCollapsibleBlock);
    const liveStepCount = liveLedgerBlocks.filter((b) => b.kind === "tool_use").length;

    // 展开态下若存在过程步骤，将尾部纯展示回复/交互卡片直接置于限高过程框下方，
    // 确保最终流式回复与审批卡始终完整铺开、且不因字符阈值中途跨框重挂。
    let splitAt = rows.length;
    if (liveProcessOpen && hasProcessContent) {
      while (splitAt > 0 && rows[splitAt - 1].trailingEligible) {
        splitAt -= 1;
      }
    }
    const visibleProcessRows = liveProcessOpen ? rows.slice(0, splitAt) : compactRows;
    const trailingDisplayRows = liveProcessOpen && hasProcessContent ? rows.slice(splitAt) : [];
    // Compute ProcessViewport's followKey EXCLUSIVELY from rows inside the
    // process viewport — once final reply prose streams outside in
    // `trailingDisplayRows`, the process viewport stays completely idle instead
    // of running 60 Hz scrollTop writes & layout reflows.
    const lastProcessRow = visibleProcessRows[visibleProcessRows.length - 1];
    const liveFollowKey = `${visibleProcessRows.length}:${lastProcessRow?.key ?? ""}:${lastProcessRow?.followSig ?? ""}`;
    const caretNode = tailInsideSegment ? (
      <div className="mt-1.5 flex items-center gap-1.5">
        <IconLoader2 size={12} className="animate-spin text-accent" />
        {upstreamIssue && <UpstreamRetryHint issue={upstreamIssue} />}
      </div>
    ) : null;

    const renderSegmentRows = (list: SegmentRow[]) =>
      list.map((row) => (
        <div
          key={row.key}
          // 纯入场动画壳，不带任何布局属性：行间距由行内容自己给（文本行走
          // MessageRow 的 tightTop，批次行走节点自己的 mt-[var(--chat-block-gap)]）。
          // 这里再带一份 margin 会和内容那份叠加/抵消不定，间距随行形态漂移。
          className="chat-enter"
        >
          {row.node}
        </div>
      ));

    const processBounded = liveProcessOpen && hasProcessContent && !liveProcessFullHeight;

    const inner = (
      <ProcessViewport
        bounded={processBounded}
        phase="running"
        active={isActive}
        autoFollow={liveProcessOpen && hasProcessContent}
        followKey={liveFollowKey}
        stepCount={liveStepCount}
        onOverflowChange={setLiveProcessOverflowing}
      >
        {renderSegmentRows(visibleProcessRows)}
        {/* 光标：若尾部正文已拆到过程框下方则跟在正文末尾，否则留在过程框底部一起贴底滚动。 */}
        {trailingDisplayRows.length === 0 && caretNode}
      </ProcessViewport>
    );

    const spineFollowsAssistant =
      spineOpener.kind === "liveSpineStart" && Boolean(spineOpener.followsAssistant);
    const spineReplyTo = turnMeta?.replyTo;
    return (
      <div key={`${keyPrefix}:live-spine`} className="px-[var(--chat-gutter)]">
        {/* 运行中的过程面与完成态共用同一张台账卡：台头在数步子、回合结束后由
            TurnPanel 接手同一形态，只把台头翻成回执。台头整行是过程明细的展开
            开关（2026-09-30）——收拢态 data-open=false，台头下不发分隔发丝线，
            与完成态折叠面板同形。 */}
        <div
          className={cn(
            "chat-turn mx-auto max-w-5xl",
            spineReplyTo?.length || spineFollowsAssistant
              ? "mt-[var(--chat-row-gap-turn-lead)]"
              : "mt-[var(--chat-row-gap-assistant)]",
          )}
        >
          {spineReplyTo && spineReplyTo.length > 0 && (
            <TurnReplyQuoteBar
              quotes={spineReplyTo}
              onJumpToCard={jumpToMessage}
              taskGraph={isBotContact ? botTaskGraph : undefined}
              onJumpToOrigin={handleJumpToOrigin}
            />
          )}
          <div className="chat-ledger" data-phase="running" data-open={liveProcessOpen ? "true" : "false"}>
            <div className="chat-ledger-head-row">
              <LiveLedgerHead
                turnMeta={
                  turnMeta?.model
                    ? turnMeta
                    : { ...turnMeta, startedAt: turnMeta?.startedAt ?? Date.now(), model: sessionModel ?? undefined }
                }
                blocks={liveLedgerBlocks}
                open={liveProcessOpen}
                leadingAvatar={botReplyAvatar}
                onToggle={() => {
                  // 展开高度剧变，先挂起贴底跟随再翻转（与 TurnPanel 手动折叠同款）。
                  pauseBottomAnchor();
                  setLiveProcessOpen((v) => !v);
                }}
              />
              {liveProcessOpen && hasProcessContent && (liveProcessOverflowing || liveProcessFullHeight) && (
                <ProcessHeightToggle
                  fullHeight={liveProcessFullHeight}
                  onToggle={() => {
                    pauseBottomAnchor();
                    setLiveProcessFullHeight((v) => !v);
                  }}
                />
              )}
            </div>
            <div className="chat-ledger-body">{inner}</div>
          </div>
          {trailingDisplayRows.length > 0 && (
            <div className="mt-2">
              {renderSegmentRows(trailingDisplayRows)}
              {caretNode}
            </div>
          )}
        </div>
      </div>
    );
  }, [beforeMap, botReplyAvatar, botTaskGraph, handleJumpToOrigin, handleOpenPlan, isActive, isBotContact, jumpToMessage, liveProcessFullHeight, liveProcessOpen, liveProcessOverflowing, pauseBottomAnchor, projectPath, sessionModel, upstreamIssue]);

  // Precompute per-turn usage details once per `usageHistory` update so
  // `MessageRow` receives a stable `turnFooterUsage` reference across renders
  // (calling `turnUsageDetail` inside `renderListItem` allocated a new object
  // every pass and defeated `React.memo`).
  const turnUsageByEndedAt = useMemo(() => {
    const map = new Map<number, TurnUsageDetail>();
    if (!usageHistory || usageHistory.length === 0) return map;
    const cumulative =
      sessionProviderId != null && CUMULATIVE_USAGE_PROVIDER_IDS.has(sessionProviderId);
    for (const r of usageHistory) {
      if (map.has(r.endedAt)) continue;
      const detail = turnUsageDetail(usageHistory, r.endedAt, cumulative);
      if (detail) map.set(r.endedAt, detail);
    }
    return map;
  }, [usageHistory, sessionProviderId]);

  // Render a single item for LegendList's renderItem.
  const renderListItem = useCallback(
    ({ item }: { item: RenderItem }) => {
      if (item.kind === "single") {
        // Pre-rendered live segment (see `liveSpine`) — the element is
        // already fully built, including its own gutter/max-width chrome.
        if (item.liveSpine) return <>{item.liveSpine}</>;
        const m = item.msg;
        const isUser = m.role === "user";
        const originTask =
          isUser && isBotContact
            ? (botTaskGraph.byOriginUserMessageId.get(m.id) ?? null)
            : null;
        const rowNode = (
          <RenderErrorBoundary>
            <MessageRow
              msg={m}
              isStreamingTail={item.isStreamingTail}
              liveTurn={item.live}
              isTurnTail={item.isTurnTail}
              isTurnLead={item.isTurnLead}
              tightTop={item.tightTop}
              inWorkerRail={Boolean(item.workerRail)}
              beforeMap={beforeMap}
              hideTurnStat={item.live}
              leadingAvatar={botReplyAvatar}
              turnFooterUsage={
                !isUser && item.isTurnTail && m.turnMeta?.endedAt !== undefined
                  ? (turnUsageByEndedAt.get(m.turnMeta.endedAt) ?? null)
                  : undefined
              }
              canEdit={isUser && !sessionBusy && (sessionSupportsRevision || m.id === lastUserMessageId)}
              canRetract={isUser && !sessionBusy && sessionSupportsRevision}
              isEditing={editingMessageId === m.id}
              onStartEdit={handleStartEdit}
              onSubmitEdit={handleEditSubmit}
              onCancelEdit={handleCancelEdit}
              onRetract={handleRetract}
              onFork={isBotContact ? undefined : handleFork}
              onScrollToTop={!isUser && item.isTurnTail ? scrollToTurnTop : undefined}
              scrollToTopFallbackId={!isUser && item.isTurnTail ? m.id : undefined}
              onOpenPlan={handleOpenPlan}
              projectPath={projectPath}
              originTask={originTask}
              onJumpToTaskLatest={originTask ? handleJumpToTaskLatest : undefined}
            />
          </RenderErrorBoundary>
        );
        return (
          <div className="px-[var(--chat-gutter)]">
            <div className={cn("mx-auto max-w-5xl", item.live && "chat-enter")}>
              {item.workerRail ? (
                <div
                  className={cn(
                    "bot-worker-rail",
                    item.workerRail === "worker"
                      ? item.workerRailStart
                        ? "pt-[3px]"
                        : "pt-[1px]"
                      : "pt-1.5",
                    item.workerRailEnd
                      ? "pb-1"
                      : item.workerRail === "worker"
                        ? "pb-[1px]"
                        : undefined,
                  )}
                >
                  {rowNode}
                </div>
              ) : (
                rowNode
              )}
            </div>
          </div>
        );
      }
      if (item.kind === "opsGroup") {
        return (
          <div className="px-[var(--chat-gutter)]">
            <div
              className={cn(
                "mx-auto max-w-5xl",
                item.tightTop
                  ? "mt-[var(--chat-block-gap)]"
                  : "mt-[var(--chat-row-gap-assistant)]",
              )}
            >
              {/* Turn stat row when this group opens the turn (the opener
                  message's blocks all folded into it). Mirrors MessageRow's
                  stat placement. */}
              {item.turnMeta && (
                <TurnStatRow
                  meta={item.turnMeta}
                  op={newestRunningTool(item.blocks)}
                  leadingAvatar={botReplyAvatar}
                />
              )}
              <div>
                {item.leading && item.leading.length > 0 && (
                  <RenderErrorBoundary>
                    <MessageBlocks
                      blocks={item.leading}
                      beforeMap={beforeMap}
                      onOpenPlan={handleOpenPlan}
                      projectPath={projectPath}
                    />
                  </RenderErrorBoundary>
                )}
                {/* turnActive is always true: opsGroup rows exist only while
                    the turn streams, so every group's header ticker stays live
                    (the group whose tool is executing shows it rolling; the
                    rest show their last op dimmed). */}
                <RenderErrorBoundary>
                  <BatchToolGroup
                    blocks={item.blocks}
                    turnActive
                    thinkingActive={
                      Boolean(item.isStreamingTail) && item.blocks[item.blocks.length - 1]?.kind === "thinking"
                    }
                    projectPath={projectPath}
                  />
                </RenderErrorBoundary>
              </div>
              {item.isStreamingTail && (
                <div className="mt-1.5 flex items-center gap-1.5">
                  <IconLoader2 size={12} className="animate-spin text-accent" />
                </div>
              )}
            </div>
          </div>
        );
      }
      if (item.kind === "editRun" || item.kind === "readRun" || item.kind === "bashRun" || item.kind === "toolRun") {
        // Defensive fallback mirroring the opsGroup branch: live edit/read/bash/tool
        // runs are consumed by wrapLiveSpine and never reach a standalone list
        // cell — this only renders if the spine extraction ever skips.
        return (
          <div className="px-[var(--chat-gutter)]">
            <div
              className={cn(
                "mx-auto max-w-5xl",
                item.tightTop
                  ? "mt-[var(--chat-block-gap)]"
                  : "mt-[var(--chat-row-gap-assistant)]",
              )}
            >
              <RenderErrorBoundary>
                {item.kind === "editRun" ? (
                  <EditRunRow blocks={item.blocks} beforeMap={beforeMap} live projectPath={projectPath} />
                ) : item.kind === "readRun" ? (
                  <ReadRunRow blocks={item.blocks} live projectPath={projectPath} />
                ) : item.kind === "bashRun" ? (
                  <BashRunRow blocks={item.blocks} live />
                ) : (
                  <ToolRunRow blocks={item.blocks} live projectPath={projectPath} />
                )}
              </RenderErrorBoundary>
            </div>
          </div>
        );
      }
      if (item.kind === "pendingTurn") {
        // Synthesized pre-token running row: just the stat row (which carries
        // its own live equalizer) plus a blinking caret, mirroring a real
        // streaming assistant message's tail so the feedback reads as "the
        // model is about to speak". Disappears once a real assistant turnMeta
        // exists (groupMessagesForRender stops emitting it).
        const pendingReplyTo = item.turnMeta.replyTo;
        return (
          <div className="px-[var(--chat-gutter)]">
            <div
              className={cn(
                "mx-auto max-w-5xl",
                pendingReplyTo?.length || item.followsAssistant
                  ? "mt-[var(--chat-row-gap-turn-lead)]"
                  : "mt-1",
              )}
            >
              {pendingReplyTo && pendingReplyTo.length > 0 && (
                <TurnReplyQuoteBar
                  quotes={pendingReplyTo}
                  onJumpToCard={jumpToMessage}
                  taskGraph={isBotContact ? botTaskGraph : undefined}
                  onJumpToOrigin={handleJumpToOrigin}
                />
              )}
              <TurnStatRow meta={item.turnMeta} leadingAvatar={botReplyAvatar} />
              <div className="mt-1.5 flex items-center gap-1.5">
                <IconLoader2 size={12} className="animate-spin text-accent" />
                {upstreamIssue && <UpstreamRetryHint issue={upstreamIssue} />}
              </div>
            </div>
          </div>
        );
      }
      // Live-segment sentinels are consumed by the accumulation pass
      // (listItems) and must never reach a renderer; returning null here keeps
      // the type narrowing honest instead of pretending they carry turnGroup
      // fields.
      if (item.kind === "liveSpineStart" || item.kind === "liveSpineEnd") {
        return null;
      }
      // item.kind === "turnGroup"
      // turnActive: the turn is still streaming AND the model hasn't started
      // its final reply yet (no post-tool text). While active the TurnPanel
      // auto-expands to show live progress — including any narration text the
      // model weaves between tool calls. The moment the final reply text
      // arrives (textMsgs becomes non-empty) the process recedes (panel
      // auto-collapses) so the user's focus moves to the reply.
      const turnActive = item.isStreamingTail && item.textMsgs.length === 0;
      // 完成态摘要统计：步数 = 过程面板里的工具调用数；文件数与 ±行数 =
      // 回合尾部 turn-files 卡记录的实际改动。
      let stepCount = 0;
      for (const b of item.panelBlocks) {
        if (b.kind === "tool_use") stepCount++;
      }
      let filesTouched = 0;
      let statAdds = 0;
      let statDels = 0;
      for (const tm of item.textMsgs) {
        for (const b of tm.blocks) {
          if (b.kind !== "turn-files") continue;
          filesTouched += b.files.length;
          for (const f of b.files) {
            statAdds += f.adds;
            statDels += f.dels;
          }
        }
      }
      // Token usage for THIS turn (null until the turn-end snapshot lands).
      // Displayed in the turn footer alongside model & duration.
      const turnUsage =
        item.turnMeta?.endedAt !== undefined
          ? (turnUsageByEndedAt.get(item.turnMeta.endedAt) ?? null)
          : null;
      const turnStats =
        stepCount > 0 || filesTouched > 0
          ? {
              steps: stepCount,
              files: filesTouched,
              adds: statAdds,
              dels: statDels,
            }
          : undefined;
      const resolvedTurnMeta = item.turnMeta?.model
        ? item.turnMeta
        : item.turnMeta
          ? { ...item.turnMeta, model: sessionModel ?? undefined }
          : undefined;
      const hasAnyReplyText = item.textMsgs.some((m) =>
        m.blocks.some((b) => b.kind === "text" && b.text.trim().length > 0),
      );
      const body = (
        <>
          {/* The process panel renders for EVERY turn so the turn header stays
              consistent across normal sessions and Bot contact chats (with Bot
              contacts keeping thinking/process steps collapsed by default and
              displaying the Bot's avatar in the reply header). */}
          <RenderErrorBoundary>
            <TurnPanel
              blocks={item.panelBlocks}
              beforeMap={beforeMap}
              turnActive={turnActive}
              turnEnded={!item.isStreamingTail}
              defaultCollapsed={isBotContact}
              leadingAvatar={botReplyAvatar}
              turnMeta={resolvedTurnMeta}
              stats={turnStats}
              onOpenPlan={handleOpenPlan}
              onToggleCollapse={pauseBottomAnchor}
              projectPath={projectPath}
            />
          </RenderErrorBoundary>
          {/* Text replies (and plan / turn-files / error blocks) stay visible
              below the panel. hideTurnStat is ALWAYS set. */}
          {(() => {
            let lastTextIdx = -1;
            for (let i = item.textMsgs.length - 1; i >= 0; i--) {
              if (
                item.textMsgs[i].blocks.some(
                  (b) => b.kind === "text" && b.text.trim().length > 0,
                )
              ) {
                lastTextIdx = i;
                break;
              }
            }
            // Keep lastTextIdx = -1 when there is no reply text so MessageRow
            // doesn't render a duplicate footer alongside the turnGroup fallback
            // footer below.
            return item.textMsgs.map((msg, idx) => (
              <MessageRow
                key={msg.id}
                msg={msg}
                isStreamingTail={item.isStreamingTail && idx === item.textMsgs.length - 1}
                isTurnTail={item.isTurnTail && idx === lastTextIdx}
                turnFooterMeta={
                  item.isTurnTail && idx === lastTextIdx
                    ? resolvedTurnMeta
                    : undefined
                }
                turnFooterUsage={
                  item.isTurnTail && idx === lastTextIdx
                    ? turnUsage
                    : undefined
                }
                beforeMap={beforeMap}
                hideTurnStat
                tightTop={idx === 0}
                onOpenPlan={handleOpenPlan}
                projectPath={projectPath}
                onFork={isBotContact ? undefined : handleFork}
                onScrollToTop={
                  item.isTurnTail && idx === lastTextIdx ? scrollToTurnTop : undefined
                }
                scrollToTopFallbackId={
                  item.isTurnTail && idx === lastTextIdx ? item.textMsgs[0]?.id : undefined
                }
              />
            ));
          })()}
          {item.isTurnTail && !hasAnyReplyText && (resolvedTurnMeta || turnUsage) && (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 border-t border-edge/25 pt-2 opacity-70 transition-opacity hover:opacity-100">
              <div className="-ml-1.5 inline-flex items-center gap-1">
                <button
                  type="button"
                  onClick={(e) => scrollToTurnTop(e.currentTarget, item.textMsgs[0]?.id)}
                  title={t("chatStream.backToTurnTopTooltip")}
                  aria-label={t("chatStream.backToTurnTopTooltip")}
                  className={cn(
                    "inline-flex items-center justify-center rounded-md text-content-subtle transition-colors hover:bg-surface-hover hover:text-content",
                    isElectron
                      ? "h-6 gap-1 px-1.5 text-[11.5px]"
                      : "h-7 w-7 active:bg-surface-hover",
                  )}
                >
                  <IconArrowUp size={isElectron ? 13.5 : 14} />
                  {isElectron && <span>{t("chatStream.backToTurnTop")}</span>}
                </button>
              </div>
              <TurnFooterMeta meta={resolvedTurnMeta} usage={turnUsage} className="ml-auto" />
            </div>
          )}
          {turnActive && (
            <div className="mt-1.5 flex items-center gap-1.5">
              <IconLoader2 size={12} className="animate-spin text-accent" />
              {upstreamIssue && <UpstreamRetryHint issue={upstreamIssue} />}
            </div>
          )}
        </>
      );
      // 每个回合现在都渲染过程面板（无过程数据的回合只剩台头行），因此统一
      // 走生命线结构：卡片与回复挂同一根 .chat-turn 上（方案A 的识别骨架）。
      // 外层的上边距用 assistant 行间距（不是块间距）：运行中的支架用的就是这
      // 一档，完成时若换成块间距，卡片会在回合结束的瞬间往上跳 4px；它也保证
      // 回合卡与前后其它 assistant 内容同节奏。卡内的行间距另算（块间距）。
      const turnReplyTo = resolvedTurnMeta?.replyTo;
      const turnSourceMsgId = item.textMsgs[0]?.id;
      return (
        <div
          key={item.textMsgs[0]?.id ?? `turn-${item.turnMeta?.startedAt ?? ""}`}
          className="px-[var(--chat-gutter)]"
        >
          <div
            className={cn(
              "mx-auto max-w-5xl",
              turnReplyTo?.length || item.followsAssistant
                ? "mt-[var(--chat-row-gap-turn-lead)]"
                : "mt-[var(--chat-row-gap-assistant)]",
            )}
          >
            {turnReplyTo && turnReplyTo.length > 0 && (
              <TurnReplyQuoteBar
                quotes={turnReplyTo}
                onJumpToCard={jumpToMessage}
                taskGraph={isBotContact ? botTaskGraph : undefined}
                sourceMessageId={turnSourceMsgId}
                onJumpToOrigin={handleJumpToOrigin}
              />
            )}
            {/* 生命线竖脊：过程面板与最终回复挂同一根线上（方案A 的识别骨架）。
                aria-hidden —— 纯装饰，状态语义由摘要行文本承载。 */}
            <div
              data-turn-top
              className="chat-turn"
            >
              {body}
            </div>
          </div>
        </div>
      );
    },
    [beforeMap, sessionBusy, editingMessageId, lastUserMessageId, handleEditSubmit, sessionId, projectPath, upstreamIssue, pauseBottomAnchor, turnUsageByEndedAt, scrollToTurnTop, isBotContact, botReplyAvatar, botTaskGraph, jumpToMessage, handleJumpToOrigin, handleJumpToTaskLatest],
  );

  // Footer rendered after all message items. The plan card and per-turn
  // modified-files card used to live here as session-global singletons; both
  // now render INLINE in the stream as per-turn blocks (kind: "plan" and
  // kind: "turn-files"). The footer's remaining job: the BACKGROUND TASKS
  // BAR — an honest account of work still running after the turn's logical
  // end (backgrounded bash commands, background subagents — provider
  // neutral, OpenCode server-side jobs included), with per-task stop
  // controls; folds into a settled summary once everything finishes. While
  // the main turn is in flight the stream carries its own spinner
  // (pendingTurn / turnActive), so we stay out of the way then. Memoized so
  // LegendList sees a stable element reference across renders that don't
  // change the visible state (avoids needless list re-renders).
  const quickRepliesEnabled = useSessionStore((s) => s.quickRepliesConfig.enabled);
  const quickRepliesDisplayMode = useSessionStore((s) =>
    resolveQuickReplyDisplayMode(s.quickRepliesConfig),
  );
  const isActivePane = useSessionStore((s) => s.activeSessionId === sessionId);
  const lastMessageRole = messages.length > 0 ? messages[messages.length - 1]?.role : null;
  const canShowQuickReplies =
    quickRepliesEnabled &&
    !empty &&
    !effectiveHideComposer &&
    !isAutomationSession &&
    !sessionBusy &&
    !orchBlocking &&
    !hasPendingPrompt &&
    lastMessageRole === "assistant";
  const showInlineQuickReplies =
    canShowQuickReplies && quickRepliesDisplayMode === "inline";
  const showCollapsedQuickReplies =
    canShowQuickReplies &&
    quickRepliesDisplayMode === "collapsed" &&
    !unloadComposer &&
    !(hasPendingPrompt && !composerPortalTarget);

  const handleQuickReplyPick = useCallback(
    (item: QuickReplyItem, forceInsert: boolean) => {
      if (orchBlocking || textareaLocked) return;
      const { cleanText, cursorOffset } = splitCursorPlaceholder(item.text);
      const trimmed = cleanText.trim();
      if (!trimmed) return;
      const willSend =
        item.action === "send" &&
        !forceInsert &&
        !hasComposerContent &&
        !sessionBusy &&
        !useSessionStore.getState().taskScheduleBySession[sessionId];
      if (willSend) {
        void sendPrompt(
          trimmed,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          sessionId,
        ).then((sent) => {
          if (sent) {
            lastUserScrollUpAtRef.current = 0;
            setUserPausedFollowSync(false);
            setSendLaunching(true);
          }
        });
        return;
      }
      const ed = editorRef.current;
      if (!ed) return;
      if (!hasComposerContent && valueRef.current === "") {
        ed.setText(cleanText);
        if (cursorOffset !== null) {
          ed.setCaretOffset(cursorOffset);
        }
      } else {
        const beforeCaret = ed.getCaretOffset();
        ed.insertText(cleanText);
        if (cursorOffset !== null && beforeCaret >= 0) {
          ed.setCaretOffset(beforeCaret + cursorOffset);
        }
      }
    },
    [orchBlocking, textareaLocked, hasComposerContent, sessionBusy, sessionId, sendPrompt],
  );

  const listFooter = useMemo(() => {
    const hasRunningBg =
      bashTasks.some((t) => t.status === "running") ||
      subagents.some((a) => a.status === "running") ||
      services.length > 0;
    const showBg = !isRunning && !orchBlocking && hasRunningBg;
    if (!showBg && !showInlineQuickReplies) return null;
    return (
      <>
        {showBg && (
          <BackgroundTasksBar
            bashTasks={bashTasks}
            subagents={subagents}
            services={services}
            turnEnded={!isRunning && !orchBlocking}
            onStopBashTask={stopBashTask ? (task) => void stopBashTask(sessionId, task.taskId) : undefined}
            onStopSubagent={
              stopBashTask
                ? (agent) => void stopBashTask(sessionId, agent.taskId).catch(() => undefined)
                : undefined
            }
            onStopService={stopService ? (service) => void stopService(sessionId, service) : undefined}
            onOpenService={(service) => openUrlInBrowser(`http://localhost:${service.port}`)}
            onOpenNode={(kind) => activityClusterHandle.current?.openNode(kind)}
          />
        )}
        {showInlineQuickReplies && (
          <QuickReplyBar
            variant="inline"
            isActive={isActivePane}
            composerHasContent={hasComposerContent}
            onPick={handleQuickReplyPick}
          />
        )}
      </>
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    isRunning,
    orchBlocking,
    bashTasks,
    subagents,
    services,
    sessionId,
    stopBashTask,
    stopService,
    openUrlInBrowser,
    showInlineQuickReplies,
    isActivePane,
    hasComposerContent,
    handleQuickReplyPick,
  ]);

  // Older-messages loading indicator. Shown only when a paginated fetch is in
  // flight for this session. A thin row at the very top of the stream.
  const listHeader = useMemo(() => {
    if (!loadingOlder) return null;
    return (
      <div className="flex items-center justify-center py-2">
        <IconLoader2 size={12} className="animate-spin text-accent" />
      </div>
    );
  }, [loadingOlder]);

  // 方案A: fold the live partition's segment sentinels into the list the
  // virtualizer actually sees. Done HERE (not in groupMessagesForRender) so
  // the row elements are built once, by the same callback that renders every
  // other row — the wrapping is a presentation concern and the grouping pass
  // stays a pure data transform. When the turn isn't streaming there are no
  // sentinels and this is a straight passthrough.
  const listItems = useMemo(() => {
    const out: RenderItem[] = [];
    let i = 0;
    while (i < renderItems.length) {
      const it = renderItems[i];
      if (it.kind === "liveSpineStart") {
        let end = i;
        while (end < renderItems.length && renderItems[end].kind !== "liveSpineEnd") end++;
        const spineAnchor = it.turnMeta?.startedAt ?? i;
        const wrapped = wrapLiveSpine(renderItems.slice(i, end + 1), `ls:${spineAnchor}`);
        if (wrapped) {
          // The row carries its own element (`liveSpine`); the placeholder msg
          // only satisfies the single-item shape — renderListItem returns
          // `liveSpine` before ever touching it.
          out.push({
            kind: "single",
            msg: LIVE_SPINE_SENTINEL_MESSAGE,
            liveKey: `live-spine:${spineAnchor}`,
            isStreamingTail: false,
            isTurnTail: false,
            liveSpine: wrapped,
          });
          i = end + 1;
          continue;
        }
      }
      out.push(it);
      i++;
    }
    return out;
  }, [renderItems, wrapLiveSpine]);

  // Only pass external render dependencies to LegendList's extraData so
  // streaming deltas on the tail don't force every settled historical item to
  // re-render and re-measure on each frame.
  const listExtraData = useMemo(
    () => ({
      editingMessageId,
      sessionBusy,
      lastUserMessageId,
      beforeMap,
      usageHistory,
      upstreamIssue,
      sessionProviderId,
      projectPath,
      botTaskGraph,
    }),
    [
      editingMessageId,
      sessionBusy,
      lastUserMessageId,
      beforeMap,
      usageHistory,
      upstreamIssue,
      sessionProviderId,
      projectPath,
      botTaskGraph,
    ],
  );

  /** Message-level context menu (orchestration dispatch entry points):
   *  派发并跟踪 opens the wizard prefilled with the message text; 移交
   *  hands the text off to a fresh session. Event delegation off the stream
   *  container — rows are memoized and stay untouched. */
  const [msgCtx, setMsgCtx] = useState<{ text: string; x: number; y: number } | null>(null);
  const msgCtxAnchor = useCursorAnchor(msgCtx);
  const handleMessageContextMenu = useCallback(
    (e: React.MouseEvent) => {
      // Desktop-only entry (orchestration RPC absent on the web/mobile shim).
      if (!isElectron) return;
      const target = e.target as HTMLElement;
      // Only plain message rows (not links / code blocks with their own menus
      // / the composer). Selections are allowed through untouched.
      const row = target.closest("[data-message-id]");
      if (!row || !row.contains(target)) return;
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed) return;
      const id = row.getAttribute("data-message-id");
      const msg = messages.find((m) => m.id === id);
      if (!msg) return;
      const text = blocksToText(msg.blocks).trim();
      if (!text) return;
      e.preventDefault();
      setMsgCtx({ text, x: e.clientX, y: e.clientY });
    },
    [messages],
  );

  return (
    // 锚定挂起 Provider:列表内折叠卡(操作条/工具卡)展开期间经
    // holdStreamAnchor 挂起底部钉住,点开的栏停在原位、内容向下展开。
    <StreamAnchorPauseContext.Provider value={holdStreamAnchor}>
    <div className="relative flex h-full flex-col" data-chat-root>
      {activeBotContact && (
        <>
          {chipsMode === "mobile" && (
            <BotContactHeader
              botId={activeBotContact.id}
              sessionId={sessionId}
              variant="mobile"
            />
          )}
          <BotNeedsYouBanner botId={activeBotContact.id} />
        </>
      )}
      {isBotWorkerSession && effectiveBotSession?.botId && (
        <BotWorkerHeader
          sessionId={sessionId}
          botId={effectiveBotSession.botId}
          parentSessionId={effectiveBotSession.parentSessionId}
          projectId={effectiveBotSession.projectId}
          title={effectiveBotSession.title}
          providerId={effectiveBotSession.providerId}
          model={effectiveBotSession.model}
          customModelId={effectiveBotSession.customModelId}
          antigravityAccountId={effectiveBotSession.antigravityAccountId}
          contextSnapshotModel={effectiveBotSession.contextSnapshot?.model}
          worktreePath={effectiveBotSession.worktreePath}
        />
      )}
      {/* Message stream area */}
      <div
        ref={streamAreaRef}
        onMouseUp={handleStreamMouseUp}
        onContextMenu={handleMessageContextMenu}
        className={cn("relative flex min-h-0", empty ? "h-0" : "flex-1")}
      >
      {/* Left-edge timeline of user messages (desktop only — on narrow phone
          screens the 20px strip overlaps the message gutter and relies on hover). */}
      {!empty && isElectron && (
        <MessageTimeline
          messages={userMessages}
          activeId={activeUserId}
          userItemIndices={userMsgToRenderIndex}
          bookmarkedItems={bookmarkedTimelineItems}
          onJumpItem={handleTimelineJump}
        />
      )}
      {/* Virtual message list */}
      {!empty && (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="min-h-0 flex-1" style={{ position: "relative" }}>
            <LegendList
              ref={virtualListRef}
              data={listItems}
              renderItem={renderListItem}
              keyExtractor={extractChatListKey}
              maintainScrollAtEnd={
                userPausedFollow || anchorSuspension === "full"
                  ? // User explicitly scrolled up, or just-completed turn fold:
                    // fully suspend bottom pinning so streaming / layout never
                    // pulls the viewport away from what the user is reading.
                    MAINTAIN_SCROLL_FULLY_SUSPENDED
                  : anchorSuspension === "layout" || foldAnchorHolds > 0
                    ? // Manual expand/collapse or open fold card: drop
                      // itemLayout/layout triggers synchronously on the click
                      // frame so LegendList doesn't snap-scroll against height
                      // growth. dataChange stays on for live streaming.
                      MAINTAIN_SCROLL_LAYOUT_SUSPENDED
                    : true
              }
              // extraData drives LegendList's "should re-render visible items
              // whose data entry didn't change" check (editing, busy state,
              // beforeMap, usage). Item-level streaming updates are tracked
              // directly via `data={listItems}`.
              extraData={listExtraData}
              initialScrollAtEnd={!targetMessageId}
              estimatedItemSize={80}
              onScroll={handleVirtualScroll}
              drawDistance={400}
              ListFooterComponent={listFooter}
              ListHeaderComponent={listHeader}
              // The activity cluster is an overlay in the stream's top-right
              // corner (see below), so the list keeps the full pane width and
              // reserves nothing for it.
              contentContainerStyle={LIST_CONTENT_CONTAINER_STYLE}
              // overscrollBehavior contain: a touch scroll starting at the
              // list's boundaries must not chain to the document (mobile
              // browsers would pan the whole shell — see the document scroll
              // lock in styles.css). The style spread lands after the
              // library's own overflow styles, on the same scroll div.
              style={LIST_STYLE}
            />
          </div>
        </div>
      )}

      {/* History-loading skeleton — shimmer rows standing in for the message
          stream while the first page of persisted messages is fetched.
          Pointer-events none: purely decorative, disappears the moment the
          real messages land in the bucket. */}
      {historyLoading && (
        <div className="pointer-events-none absolute inset-0 z-20 mx-auto w-full max-w-5xl space-y-8 overflow-hidden px-[var(--chat-gutter)] pt-12">
          <HistorySkeleton />
        </div>
      )}

      {/* Floating [copy | add bookmark | add to chat | ask side chat] toolbar
          over the current text selection (portals to body — see
          SelectionToolbar). */}
      {selectionToolbar && (
        <SelectionToolbar
          state={selectionToolbar}
          onAddBookmark={handleAddBookmark}
          onAddToChat={handleAddSelectionToChat}
          onAskSideChat={handleAskSideChat}
          showAddToChat={!effectiveHideComposer}
          onClose={() => setSelectionToolbar(null)}
        />
      )}

      {/* One-shot fly-to-rail bookmark dot (portals to body). */}
      {bookmarkFlyFrom && (
        <BookmarkFly from={bookmarkFlyFrom} targetRef={bookmarkNodeRef} onDone={() => setBookmarkFlyFrom(null)} />
      )}

      {/* Floating Jump-Back return stack pill + Jump-to-bottom button */}
      {(jumpBackStack.length > 0 || showJumpBottom) && (
        <div className="pointer-events-none absolute inset-x-0 bottom-2 z-30 flex items-center justify-center gap-2">
          {jumpBackStack.length > 0 && (
            <div className="pointer-events-auto inline-flex items-center gap-1 rounded-full border border-accent/55 bg-surface-card py-1 pl-2.5 pr-1 text-xs shadow-lg">
              <button
                type="button"
                onClick={handlePopJumpBack}
                className="inline-flex items-center gap-1.5 font-medium text-accent-strong transition-opacity hover:opacity-85"
              >
                <IconArrowBackUp size={13} className="shrink-0" />
                <span>{t("bots.replyQuote.jumpBack")}</span>
                {jumpBackStack[jumpBackStack.length - 1]?.label && (
                  <span className="max-w-[180px] truncate text-[11px] font-normal text-content-muted">
                    ({jumpBackStack[jumpBackStack.length - 1]!.label})
                  </span>
                )}
              </button>
              <button
                type="button"
                onClick={() => setJumpBackStack([])}
                title={t("bots.replyQuote.jumpBackDismiss")}
                aria-label={t("bots.replyQuote.jumpBackDismiss")}
                className="flex h-5 w-5 items-center justify-center rounded-full text-content-subtle transition-colors hover:bg-surface-hover hover:text-content"
              >
                <IconX size={11} />
              </button>
            </div>
          )}
          {showJumpBottom && (
            <button
              onClick={jumpToBottom}
              className={cn(
                "pointer-events-auto flex items-center gap-1 rounded-full",
                "border border-content-subtle/40 bg-surface-hover px-2.5 py-1.5 shadow-md transition-all",
                "hover:brightness-95 dark:hover:brightness-110",
              )}
              title={t("chat.jumpToBottom")}
            >
              <IconArrowDown size={14} className="text-content" />
              {newWhileAway > 0 && (
                <span className="animate-[live-badge-in_220ms_ease-out] text-xs tabular-nums text-content-muted">
                  {t("chat.live.newActivity", { n: newWhileAway })}
                </span>
              )}
            </button>
          )}
        </div>
      )}
      {/* 悬浮活动卡片组（Desktop 右侧边缘；Mobile 顶部右侧悬浮） */}
      {!empty && hasActivity && (
        <ActivityCluster
          subagents={subagents}
          todos={todos}
          planBlocks={planBlocks}
          bookmarks={bookmarks}
          bashTasks={bashTasks}
          services={services}
          onStopBashTask={(task) => void stopBashTask(sessionId, task.taskId)}
          onClearSettledCommands={() => void clearSettledTasks(sessionId, "commands")}
          onClearSettledSubagents={() => void clearSettledTasks(sessionId, "subagents")}
          onStopService={(service) => void stopService(sessionId, service)}
          onOpenService={(service) => openUrlInBrowser(`http://localhost:${service.port}`)}
          sideChats={sideChats}
          sideChatRunningIds={sideChatRunningIds}
          onOpenSideChat={(sc) => {
            const st = useSessionStore.getState();
            if (st.activeSessionId !== sessionId) void st.openTab(sessionId);
            st.openSideChatPanel();
            void st.selectSideChat(sc.id);
          }}
          automations={scopedAutomations}
          onOpenSchedPanel={() => openSchedPanel(sessionId)}
          onNewSched={() => setTaskScheduleEditorOpen(sessionId, true)}
          waiting={!!pendingQuestion}
          isBookmarkStale={(b) => !msgToRenderIndex.has(b.messageId)}
          onPickBookmark={(b) => jumpToMessage(b.messageId, b.excerpt)}
          onPickSubagent={(agent) => openSubagentTranscript(sessionId, agent.taskId)}
          onRemoveBookmark={(b) => void removeBookmark(sessionId, b.id)}
          onRenameBookmark={(b, title) => void renameBookmark(sessionId, b.id, title)}
          onPickPlan={(p) => openPlanDrawer(sessionId, p)}
          bookmarkNodeRef={bookmarkNodeRef}
          handleRef={activityClusterHandle}
        />
      )}
      </div>

      {/* Empty-thread welcome stage — fills the upper space above the
          bottom-docked composer (and also covers split-view portal mode). */}
      {empty && (
        <div
          className={cn(
            resolvedSession?.kind === "side"
              ? "flex items-center justify-center overflow-y-auto px-[var(--chat-gutter)] pb-6 pt-6"
              : "overflow-y-auto px-[var(--chat-gutter)] pb-6 pt-5",
            composerPortalTarget ? "absolute inset-0" : "min-h-0 flex-1",
          )}
        >
          {resolvedSession?.kind === "side" ? (
            <div className="flex max-w-xs flex-col items-center gap-2.5 text-center">
              <div
                className={cn(
                  "flex h-9 w-9 items-center justify-center rounded-full border",
                  resolvedSession.hasParentContext
                    ? "border-accent/35 bg-accent/10 text-accent"
                    : "border-edge bg-surface-card text-content-muted",
                )}
              >
                {resolvedSession.hasParentContext ? (
                  <IconGitFork size={16} />
                ) : (
                  <IconMessages size={16} />
                )}
              </div>
              <div className="space-y-1">
                <p
                  className={cn(
                    "text-xs font-medium",
                    resolvedSession.hasParentContext ? "text-accent" : "text-content-muted",
                  )}
                >
                  {t(
                    resolvedSession.hasParentContext
                      ? "sideChat.emptyWithContextTitle"
                      : "sideChat.emptyNoContextTitle",
                  )}
                </p>
                <p className="text-[11px] leading-relaxed text-content-subtle">
                  {t(
                    resolvedSession.hasParentContext
                      ? "sideChat.emptyWithContextDesc"
                      : "sideChat.emptyNoContextDesc",
                  )}
                </p>
              </div>
            </div>
          ) : activeBotContact ? (
            <BotContactWelcome botId={activeBotContact.id} />
          ) : (
            <EmptyThreadWelcome
              projectName={projectName}
              sessionId={sessionId}
              onFillPrompt={(prompt) => {
                if (!editorRef.current) return;
                editorRef.current.setText(prompt);
                setComposerValue(prompt);
                requestAnimationFrame(() => editorRef.current?.focus());
              }}
            />
          )}
        </div>
      )}

      {/* Pending decision cards (plan approval / tool approval / AskUserQuestion /
          orchestration attention). Always rendered INSIDE this pane — never
          portaled to the split composer strip (composerPortalTarget), so the
          card's position follows the asking session instead of the focused
          pane: focus flips (pointerdown selects the pane) used to teleport the
          card mid-interaction to the bottom strip, remounting it and wiping
          in-progress answers. The strip keeps only the chips row + composer
          card. min-h-0 without shrink-0 so a tall card yields to the pane
          height — each card is a flex column with overflow hidden, so it
          scrolls internally instead of clipping its footer. */}
      <div
        className={cn(
          "flex min-h-0 flex-col px-[var(--chat-gutter)]",
          (hasPendingPrompt || (isActive && !hasPendingPrompt && headWorkerPrompt)) && "pt-4",
        )}
      >
        <div className="mx-auto flex min-h-0 w-full max-w-5xl flex-col">
          {/* Plan-approval card (ExitPlanMode) - the model drafted a plan in
              plan mode and is awaiting the user's approve/reject decision.
              Yields to a pending tool approval (which blocks everything). */}
          {pendingPlanApproval && !headApproval && (
            <PlanApprovalPrompt
              sessionId={sessionId}
              plan={pendingPlanApproval.plan}
              onViewPlan={() => {
                // Open the plan tab in the editor column (PlanViewer read
                // view) - the same entry as the capsule / plan cards. Seed it
                // with the staged draft (if any prior edits exist) so
                // re-opening the viewer preserves in-progress edits.
                const draft = useSessionStore.getState().planApprovalDraftBySession[sessionId];
                openPlanDrawer(sessionId, draft ?? pendingPlanApproval.plan);
              }}
              onApprove={(editedPlan, feedback) => {
                void submitPlanApproval(pendingPlanApproval.requestId, true, editedPlan, undefined, feedback);
              }}
              onHandoff={(target, feedback) => {
                void handoffPlanApproval(sessionId, pendingPlanApproval.requestId, target, feedback);
              }}
              onReject={(reason) => {
                void submitPlanApproval(pendingPlanApproval.requestId, false, undefined, reason);
              }}
            />
          )}

          {/* Tool-approval card (canUseTool). Highest precedence of the three
              prompts: plan approval and AskUserQuestion are suppressed while a
              tool approval is the head of the queue. */}
          {headApproval && (
            <ApprovalPrompt
              key={headApproval.requestId}
              toolName={headApproval.toolName}
              input={headApproval.input}
              description={headApproval.description}
              domain={headApproval.domain}
              desktopApp={headApproval.desktopApp}
              queuePosition={
                pendingApprovals.filter((p) => p.sessionId === sessionId).findIndex(
                  (p) => p.requestId === headApproval.requestId,
                ) + 1
              }
              queueTotal={
                pendingApprovals.filter((p) => p.sessionId === sessionId).length
              }
              onDecide={(granted, scope) =>
                void decideApproval(headApproval.requestId, granted, scope)
              }
            />
          )}

          {/* AskUserQuestion card. The composer stays visible below but is
              locked (`textareaLocked`) while a question is pending. Renders
              only when no tool approval or plan approval is pending (those
              take precedence). */}
          {activeQuestion && !headApproval && !pendingPlanApproval && (
            <QuestionPrompt
              questions={activeQuestion}
              onSubmit={(answers) => {
                void submitQuestion(answers, sessionId);
              }}
              onDismiss={dismissQuestion}
            />
          )}

          {/* Bot Worker pending approval / plan / question surfaced directly
              inside the Bot contact chat when this tab is active and the Bot
              itself has no pending prompt (gating on `isActive` keeps a hidden
              background Bot tab's ApprovalPrompt from stealing Esc keystrokes). */}
          {isActive && !hasPendingPrompt && headWorkerPrompt && (() => {
            const wSess = headWorkerPrompt.workerSession;
            const wProjName = wSess
              ? (allProjects.find((p) => p.id === wSess.projectId)?.name ?? null)
              : null;
            const bannerLabel =
              headWorkerPrompt.kind === "approval"
                ? t("bots.approval.workerBannerApproval")
                : headWorkerPrompt.kind === "plan"
                  ? t("bots.approval.workerBannerPlan")
                  : t("bots.approval.workerBannerQuestion");
            return (
              <div className="flex flex-col">
                <div className="mb-1.5 flex items-center justify-between gap-2 rounded-lg border border-amber-500/45 bg-amber-500/[0.08] px-3 py-1.5 text-[11px]">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <IconShieldLock size={13} className="shrink-0 animate-pulse text-amber-500" />
                    <span className="shrink-0 font-semibold text-amber-500">{bannerLabel}</span>
                    {wSess?.title && (
                      <span className="truncate font-medium text-content">{wSess.title}</span>
                    )}
                    {wProjName && (
                      <span className="shrink-0 rounded bg-surface-muted/80 px-1.5 py-0.5 text-[10px] text-content-subtle">
                        {wProjName}
                      </span>
                    )}
                    {workerPendingPrompts.length > 1 && (
                      <span className="shrink-0 rounded-full bg-amber-500/20 px-1.5 py-0.2 text-[10px] font-semibold tabular-nums text-amber-500">
                        1 / {workerPendingPrompts.length}
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => void openTab(headWorkerPrompt.sessionId)}
                    className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-amber-500 transition-colors hover:bg-amber-500/15"
                  >
                    <IconExternalLink size={11} />
                    <span>{t("bots.approval.workerBannerOpen")}</span>
                  </button>
                </div>

                {headWorkerPrompt.kind === "approval" && (
                  <ApprovalPrompt
                    key={headWorkerPrompt.approval.requestId}
                    toolName={headWorkerPrompt.approval.toolName}
                    input={headWorkerPrompt.approval.input}
                    description={headWorkerPrompt.approval.description}
                    domain={headWorkerPrompt.approval.domain}
                    desktopApp={headWorkerPrompt.approval.desktopApp}
                    queuePosition={1}
                    queueTotal={workerPendingPrompts.filter((x) => x.kind === "approval").length}
                    onDecide={(granted, scope) =>
                      void decideApproval(headWorkerPrompt.approval.requestId, granted, scope)
                    }
                  />
                )}

                {headWorkerPrompt.kind === "plan" && (
                  <PlanApprovalPrompt
                    sessionId={headWorkerPrompt.sessionId}
                    plan={headWorkerPrompt.planApproval.plan}
                    onViewPlan={() => {
                      const draft =
                        useSessionStore.getState().planApprovalDraftBySession[headWorkerPrompt.sessionId];
                      openPlanDrawer(
                        headWorkerPrompt.sessionId,
                        draft ?? headWorkerPrompt.planApproval.plan,
                      );
                    }}
                    onApprove={(editedPlan, feedback) => {
                      void submitPlanApproval(
                        headWorkerPrompt.planApproval.requestId,
                        true,
                        editedPlan,
                        undefined,
                        feedback,
                      );
                    }}
                    onHandoff={(target, feedback) => {
                      void handoffPlanApproval(
                        headWorkerPrompt.sessionId,
                        headWorkerPrompt.planApproval.requestId,
                        target,
                        feedback,
                      );
                    }}
                    onReject={(reason) => {
                      void submitPlanApproval(
                        headWorkerPrompt.planApproval.requestId,
                        false,
                        undefined,
                        reason,
                      );
                    }}
                  />
                )}

                {headWorkerPrompt.kind === "question" && (
                  <QuestionPrompt
                    questions={headWorkerPrompt.questions}
                    onSubmit={(answers) => {
                      void submitQuestion(answers, headWorkerPrompt.sessionId);
                    }}
                    onDismiss={() => dismissQuestionFor(headWorkerPrompt.sessionId)}
                  />
                )}
              </div>
            );
          })()}
        </div>
      </div>

      {/* Input box — always docked at the bottom (both on empty threads and
          active streams) so sending the first message causes zero layout jump. */}
      <ComposerPortal target={composerPortalTarget}>
      <div className={cn("relative shrink-0 px-[var(--chat-gutter)]", isElectron ? "pb-3" : "pb-safe-2 pt-1", effectiveHideComposer && "hidden")}>
        <div
          className={cn(
            "relative mx-auto w-full max-w-5xl",
            // Pending decision cards live in the pane above (never portaled),
            // so the column skips its top padding while one owns the input
            // area in single-pane mode — otherwise the card and the chips row would drift apart.
            !empty && !(hasPendingPrompt && !composerPortalTarget) && (isElectron ? "pt-3" : "pt-0.5"),
          )}
        >
          {/* Composer-top chips row — directory switcher (fresh LOCAL
              sessions only, hidden when there's <2 projects) then the
              working-environment picker. Both are quiet text triggers
              OUTSIDE the composer card; each hides itself once the
              conversation starts. */}
          <div className={cn("flex items-center gap-1 px-1 pb-1 empty:hidden", effectiveHideComposer && "hidden")}>
            <SessionDirectoryChip sessionId={sessionId} />
            <WorktreeModeChip sessionId={sessionId} />
          </div>
          <div className="relative">
            {!empty && !effectiveHideComposer && !(hasPendingPrompt && !composerPortalTarget) && (
              showCollapsedQuickReplies ? (
                <QuickReplyBar
                  variant="composer"
                  isActive={isActivePane}
                  composerHasContent={hasComposerContent}
                  onPick={handleQuickReplyPick}
                />
              ) : (
                <ComposerSpeedBadge streamRate={streamRate} />
              )
            )}
            <div
              ref={composerCardRef}
            // composer-card: hooks for the 方案 B polish layers in styles.css —
            // an accent hairline that lights up on focus-within. (The old
            // data-busy top-edge sweep bar is gone — 2026-11-17: running state
            // is carried by the turn ledger head + the cluster island instead.)
            className={cn(
              "composer-card relative flex min-w-0 flex-col overflow-hidden rounded-[22px] border border-edge/80 bg-surface-card shadow-[0_6px_24px_-10px_rgba(0,0,0,0.32)] transition-all duration-200",
              "focus-within:border-accent/55 focus-within:shadow-[0_8px_28px_-10px_rgba(0,0,0,0.42)]",
              // Highlight the composer while a file-tree drag hovers over it.
              dragOver && "border-accent ring-4 ring-accent/20",
              // Voice listening active glow removed
              false && "border-accent",
              // Hide the composer card entirely while a bottom prompt (approval /
              // plan approval / question) is visible in single-pane mode - the prompt takes its place
              // in the flow. In split-pane mode (composerPortalTarget != null), the prompt
              // stays in its cell while the composer stays visible in the bottom shared strip
              // but locked via `textareaLocked`.
              hasPendingPrompt && !composerPortalTarget && "hidden",
              // View-only hosts (right-panel scheduled-task pane & one-shot
              // Bot SOUL init inspection panes) hide the whole input box.
              effectiveHideComposer && "hidden",
            )}
            onDragOver={(e) => {
              // React to OUR file drag (custom MIME) and to external OS file
              // drags ("Files" — Explorer/Finder/desktop). Text-only web drags
              // are left alone so the editor keeps its normal drop behavior.
              const types = e.dataTransfer.types;
              if (types.includes(FILE_DRAG_MIME) || types.includes("Files")) {
                e.preventDefault();
                e.dataTransfer.dropEffect = "copy";
                if (!dragOver) setDragOver(true);
              }
            }}
            onDragLeave={(e) => {
              // Only clear when leaving the container itself (not when
              // crossing into a child). relatedTarget is null when the
              // pointer leaves to outside the window.
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setDragOver(false);
              }
            }}
            onDrop={(e) => {
              const path = e.dataTransfer.getData(FILE_DRAG_MIME);
              if (path) {
                e.preventDefault();
                setDragOver(false);
                setTags((prev) => [...prev, makeFileTag(path)]);
                return;
              }
              // External drop: files dragged in from outside the app.
              // Explorer-style drags resolve to a real path → file chip at
              // the original location; path-less Files (web page drags) go
              // through the paste pipeline. Text-only drags fall through to
              // the editor's own drop handling.
              const files = Array.from(e.dataTransfer.files);
              if (files.length === 0) return;
              e.preventDefault();
              setDragOver(false);
              handleExternalDrop(files);
            }}
          >
            {queue.length > 0 && (
              <div className="border-b border-edge px-2 pt-2 pb-1.5">
                <div className="mb-1 flex items-center justify-between">
                  <span className="shrink-0 text-[10px] font-medium uppercase tracking-wide text-content-subtle">
                    {t("chat.queue.header")}
                  </span>
                  <button
                    type="button"
                    onClick={() => clearPromptQueue(sessionId)}
                    title={t("chat.queue.clearTitle")}
                    className="shrink-0 rounded px-1 py-0.5 text-[10px] text-content-subtle transition-colors hover:bg-surface-muted hover:text-content"
                  >
                    {t("chat.queue.clear")}
                  </button>
                </div>
                <div className="space-y-1">
                  {queue.map((item, idx) => {
                    const expanded = expandedQueueId === item.id;
                    const isDragging = draggedQueueId === item.id;
                    const isDragOver =
                      dragOverQueueId === item.id && draggedQueueId !== item.id;
                    return (
                      <div
                        key={item.id}
                        draggable
                        onDragStart={(e) => {
                          setDraggedQueueId(item.id);
                          e.dataTransfer.effectAllowed = "move";
                          // Clear text content so Firefox fires dragstart at all.
                          try {
                            e.dataTransfer.setData("text/plain", item.id);
                          } catch {
                            /* noop */
                          }
                        }}
                        onDragOver={(e) => {
                          e.preventDefault();
                          if (draggedQueueId && draggedQueueId !== item.id) {
                            setDragOverQueueId(item.id);
                          }
                        }}
                        onDragLeave={(e) => {
                          // Only clear when leaving the card itself, not when
                          // crossing into a child (relatedTarget still inside).
                          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                            setDragOverQueueId((cur) => (cur === item.id ? null : cur));
                          }
                        }}
                        onDrop={(e) => {
                          e.preventDefault();
                          handleQueueReorder(item.id);
                        }}
                        onDragEnd={() => {
                          setDraggedQueueId(null);
                          setDragOverQueueId(null);
                        }}
                        // Slide-in entrance for newly queued prompts (cap the
                        // stagger so a big queue doesn't serialize the anim).
                        style={{ animationDelay: `${Math.min(idx * 40, 160)}ms` }}
                        className={cn(
                          "composer-q-in rounded-md border px-1.5 py-1 text-[11px] text-content transition-colors",
                          expanded
                            ? "border-accent/40 bg-accent/5"
                            : "border-edge bg-surface/50",
                          isDragging && "opacity-40",
                          isDragOver && "border-accent ring-1 ring-accent/30",
                        )}
                      >
                        <div className="flex items-center gap-1">
                          <IconGripVertical
                            size={12}
                            className="shrink-0 cursor-grab text-content-subtle opacity-40"
                          />
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedQueueId((cur) =>
                                cur === item.id ? null : item.id,
                              )
                            }
                            title={expanded ? t("chat.queue.collapse") : t("chat.queue.expand")}
                            aria-label={expanded ? t("chat.queue.collapse") : t("chat.queue.expand")}
                            className={cn(
                              "flex shrink-0 items-center justify-center rounded text-content-subtle transition-colors hover:bg-surface-muted hover:text-content",
                              isElectron ? "h-3.5 w-3.5" : "h-7 w-7",
                            )}
                          >
                            {expanded ? (
                              <IconChevronDown size={isElectron ? 11 : 14} />
                            ) : (
                              <IconChevronRight size={isElectron ? 11 : 14} />
                            )}
                          </button>
                          <span className="shrink-0 text-[10px] text-content-subtle">
                            {idx + 1}.
                          </span>
                          <span className={cn("min-w-0 flex-1", !expanded && "truncate")}>
                            {item.displayText || t("chat.queue.attachmentsOnly")}
                          </span>
                          {item.attachments && item.attachments.length > 0 && (
                            <span className="flex shrink-0 items-center gap-0.5 text-content-subtle">
                              <IconPaperclip size={11} />
                              <span className="text-[10px]">{item.attachments.length}</span>
                            </span>
                          )}
                          {!expanded && (
                            <div className="flex shrink-0 items-center gap-0.5">
                              <button
                                type="button"
                                onClick={() => void sendQueuedPromptNow(sessionId, item.id)}
                                title={t("chat.queue.sendNowTitle")}
                                aria-label={t("chat.queue.sendNow")}
                                className={cn(
                                  "flex items-center justify-center rounded text-content-subtle transition-colors hover:bg-accent/20 hover:text-accent",
                                  isElectron ? "h-3.5 w-3.5" : "h-7 w-7",
                                )}
                              >
                                <IconBolt size={isElectron ? 10 : 14} />
                              </button>
                              <button
                                type="button"
                                onClick={() => handleEditQueuedPrompt(item)}
                                title={t("common.edit")}
                                aria-label={t("common.edit")}
                                className={cn(
                                  "flex items-center justify-center rounded text-content-subtle transition-colors hover:bg-accent/20 hover:text-content",
                                  isElectron ? "h-3.5 w-3.5" : "h-7 w-7",
                                )}
                              >
                                <IconPencil size={isElectron ? 10 : 14} />
                              </button>
                              <button
                                type="button"
                                onClick={() => removeQueuedPrompt(sessionId, item.id)}
                                title={t("chat.queue.removeTitle")}
                                aria-label={t("chat.queue.removeTitle")}
                                className={cn(
                                  "flex items-center justify-center rounded text-content-subtle transition-colors hover:bg-danger/20 hover:text-danger",
                                  isElectron ? "h-3.5 w-3.5" : "h-7 w-7",
                                )}
                              >
                                <IconX size={isElectron ? 10 : 14} />
                              </button>
                            </div>
                          )}
                        </div>
                        {expanded && (
                          <div className="pt-1">
                            <div className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-surface/70 px-1.5 py-1 text-[11px] leading-relaxed text-content">
                              {item.displayText || t("chat.queue.attachmentsOnly")}
                            </div>
                            <div className="mt-1 flex items-center justify-end gap-1">
                              <button
                                type="button"
                                onClick={() => removeQueuedPrompt(sessionId, item.id)}
                                className="inline-flex items-center gap-1 rounded px-1.5 py-1 text-[11px] text-content-subtle transition-colors hover:bg-danger/10 hover:text-danger"
                              >
                                <IconX size={11} /> {t("common.remove")}
                              </button>
                              <button
                                type="button"
                                onClick={() => handleEditQueuedPrompt(item)}
                                className="inline-flex items-center gap-1 rounded px-1.5 py-1 text-[11px] text-content-muted transition-colors hover:bg-surface-muted hover:text-content"
                              >
                                <IconPencil size={11} /> {t("common.edit")}
                              </button>
                              <button
                                type="button"
                                onClick={() => void sendQueuedPromptNow(sessionId, item.id)}
                                className="inline-flex items-center gap-1 rounded bg-accent/15 px-1.5 py-1 text-[11px] font-medium text-accent transition-colors hover:bg-accent/25"
                              >
                                <IconBolt size={11} /> {t("chat.queue.sendNow")}
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
            {(visibleTags.length > 0 || uploadingItems.length > 0) && (
              <div className="flex flex-wrap gap-1 px-2 pt-2">
                {visibleTags.map((tag) => (
                  <ContentTagChip
                    key={tag.id}
                    ref={(el) => {
                      if (el) chipRefs.current.set(tag.id, el);
                      else chipRefs.current.delete(tag.id);
                    }}
                    tag={tag}
                    open={openTagId === tag.id}
                    onToggle={() => {
                      setOpenTagId((cur) => {
                        if (cur === tag.id) return null; // closing
                        // Opening: capture this chip's box so the popover can
                        // anchor to its top-right corner.
                        const el = chipRefs.current.get(tag.id);
                        if (el) setAnchorRect(el.getBoundingClientRect());
                        return tag.id;
                      });
                    }}
                    onRemove={() => {
                      setTags((prev) => prev.filter((t) => t.id !== tag.id));
                      chipRefs.current.delete(tag.id);
                      setOpenTagId((cur) => (cur === tag.id ? null : cur));
                    }}
                  />
                ))}
                {uploadingItems.map((item) => (
                  <span
                    key={item.id}
                    className="inline-flex items-center gap-1.5 rounded-md border border-accent/40 bg-accent/10 px-2 py-0.5 text-[11px] text-content"
                    title={t("chat.uploading", { name: item.name })}
                  >
                    <IconLoader2 size={11} className="shrink-0 animate-spin text-accent" />
                    <span className="max-w-[140px] truncate">{item.name}</span>
                    {item.progress > 0 && (
                      <span className="tabular-nums text-[10px] text-content-muted">
                        {item.progress}%
                      </span>
                    )}
                  </span>
                ))}
              </div>
            )}
            {pendingImages.length > 0 && (
              <div className="flex flex-wrap gap-1.5 px-2 pt-2">
                {pendingImages.map((img, i) => (
                  <div
                    key={img.id}
                    className="composer-tag-in group relative h-14 w-14 shrink-0 overflow-hidden rounded-lg border border-edge bg-surface shadow-xs transition-shadow hover:shadow-md"
                  >
                    <button
                      type="button"
                      onClick={() => setPendingImagePreviewIdx(i)}
                      title={img.name}
                      aria-label={img.name}
                      className="block h-full w-full cursor-zoom-in"
                    >
                      <img
                        src={img.dataUrl}
                        alt={img.name}
                        draggable={false}
                        className="h-full w-full object-cover"
                      />
                      <span
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-0 hidden items-center justify-center bg-black/35 text-white group-hover:flex"
                      >
                        <IconArrowsMaximize size={14} />
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => removePendingImage(img.id)}
                      aria-label={t("chat.removeImageName", { name: img.name })}
                      className={cn(
                        "absolute right-0.5 top-0.5 z-10 items-center justify-center rounded-full bg-black/70 text-white transition-colors hover:bg-black/85",
                        isElectron ? "hidden h-5 w-5 group-hover:flex" : "flex h-6 w-6",
                      )}
                    >
                      <IconX size={12} />
                    </button>
                  </div>
                ))}
                {pendingImagePreviewIdx !== null &&
                  pendingImagePreviewIdx < pendingImageMediaItems.length && (
                    <MediaLightbox
                      items={pendingImageMediaItems}
                      index={pendingImagePreviewIdx}
                      onNavigate={setPendingImagePreviewIdx}
                      onClose={() => setPendingImagePreviewIdx(null)}
                    />
                  )}
              </div>
            )}
            {/* Editor-level boundary: a Tiptap render crash here used to take
                down the whole tree (logged 2026-09-07 <ComposerEditor2>). The
                fallback card loses the input box but keeps the app alive —
                switching sessions remounts the composer fresh. */}
            {/* unloadComposer: the hidden composer of a background split pane
                (hideComposer hosts) renders NO Tiptap at all — the editor is
                the single heaviest object in the card, and refocusing the
                pane remounts the whole column anyway (portal-target flip),
                with the draft restored from composerDraftBySession. Tiptap
                undo history is the only thing lost, and it dies on that
                remount regardless. */}
            {!(unloadComposer || isBotInitSession) && (
              <RenderErrorBoundary>
                <ComposerEditor
                  ref={editorRef}
                  initialContent={initialEditorContent}
                  editable={!textareaLocked && !orchBlocking}
                  placeholder={
                    textareaLocked
                      ? t("chat.placeholderLocked")
                      : orchBlocking
                      ? t("orch.canvas.inputLocked")
                      : schedHintVisible
                        ? t("automation.composerSchedHint")
                        : sessionBusy
                          ? t("chat.placeholderQueued")
                          : activeBotContact
                            ? t("bots.contact.placeholder", { name: activeBotContact.name })
                            : t("chat.placeholderIdle")
                  }
                  onChange={stableHandleChange}
                  onEnter={stableHandleEnter}
                  onHistoryUp={handleHistoryUp}
                  onHistoryDown={handleHistoryDown}
                  historyNavEnabled={recallEnabled}
                  onPromotePaste={handlePromotePaste}
                  shouldPromotePaste={shouldPromotePaste}
                  onPasteFiles={handlePasteFiles}
                  className={cn(
                    isElectron ? "px-5 pt-3.5" : "px-3 pt-2",
                    "text-sm leading-relaxed text-content",
                    (visibleTags.length > 0 || uploadingItems.length > 0 || pendingImages.length > 0) && "pt-1.5",
                  )}
                />
              </RenderErrorBoundary>
            )}
            <div
              ref={composerActionRowRef}
              className={cn(
                "composer-action-row flex flex-nowrap items-center justify-between",
                isElectron ? "gap-2 px-3.5 pb-2.5 pt-1" : "gap-1 px-2.5 pb-1.5 pt-0.5",
              )}
            >
              <div className="composer-chips flex min-w-0 flex-1 items-center gap-1">
                {chipsMode === "collapsed" ? (
                  // Narrow desktop hosts (side-chat panel): keep the "+"
                  // attach menu right next to the collapsed settings toggle.
                  <>
                    <AttachMenuButton
                      disabled={inputBlocked}
                      onPickFiles={openAttachPicker}
                      onPickImages={() => void handlePickImages()}
                      onPickVideos={!isElectron ? () => void handlePickVideos() : undefined}
                      onPickLocalFiles={!isElectron ? () => void handlePickLocalFiles() : undefined}
                      onPickSessions={openSessionRefPicker}
                      onSlashCommand={() => insertTriggerChar("/")}
                    />
                    <ComposerToolbarToggle sessionId={sessionId} />
                  </>
                ) : (
                  // The mini pill is the ONLY inline presentation and never
                  // folds away: attach "+" → model(+effort, one merged
                  // segment) → permission → context ring, all in one bordered
                  // container at every width. `compact` (tier 1) collapses the
                  // segment labels through CSS grid shells — on mobile
                  // (`keepModelLabel`), the model+effort label stays visible.
                  <ComposerToolbar
                    sessionId={sessionId}
                    layout="pill"
                    compact={composerTier >= 1}
                    keepModelLabel={chipsMode === "mobile" || composerTier === 1}
                    hideModelEffort={chipsMode !== "mobile" && composerHideEffort}
                    attachDisabled={inputBlocked}
                    onPickFiles={openAttachPicker}
                    onPickImages={() => void handlePickImages()}
                    onPickVideos={!isElectron ? () => void handlePickVideos() : undefined}
                    onPickLocalFiles={!isElectron ? () => void handlePickLocalFiles() : undefined}
                    onPickSessions={openSessionRefPicker}
                    onSlashCommand={() => insertTriggerChar("/")}
                  />
                )}
              </div>
              {/* Right cluster: mic + provider picker + send, always visible
                  (the chip row/pill collapse in narrow mode; these don't). */}
              <div className="ml-auto flex shrink-0 items-center gap-1">
                {/* SDK picker pinned left of the send button — always visible
                    (unlike the chip row, which collapses in narrow mode); locked
                    to a read-only chip once the thread has messages. At
                    collapsed tiers the label folds away through the same grid
                    shell mechanism, leaving the brand icon. */}
                <ProviderDropdown compact={composerTier >= 1} />
                {(visualBusy && !hasComposerContent) ? (
                  <button
                    onClick={() => {
                      if (sessionBusy) void interrupt(sessionId);
                    }}
                    title={t("chat.stopGenerating")}
                    aria-label={t("chat.stopGenerating")}
                    className={cn(
                      "composer-stop inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-danger text-surface transition-all duration-150 ease-out",
                      "hover:scale-105 hover:brightness-110 active:scale-95 active:brightness-95",
                    )}
                  >
                    <IconPlayerStop size={16} />
                  </button>
                ) : (
                  <button
                    onClick={sessionBusy ? handleEnqueue : handleSend}
                    disabled={!hasComposerContent || textareaLocked}
                    title={sessionBusy ? t("chat.enqueue") : t("chat.send")}
                    aria-label={sessionBusy ? t("chat.enqueue") : t("chat.send")}
                    data-ready={hasComposerContent ? "1" : "0"}
                    onAnimationEnd={() => setSendLaunching(false)}
                    className={cn(
                      "composer-send inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-accent text-surface shadow-sm transition-all duration-150 ease-out",
                      "hover:scale-110 hover:brightness-110 hover:shadow-md hover:shadow-accent/20",
                      "active:scale-95 active:brightness-95",
                      "disabled:scale-100 disabled:cursor-not-allowed disabled:bg-surface-hover disabled:text-content-subtle disabled:shadow-none disabled:hover:scale-100",
                      // One-shot "launch" feedback after a send/enqueue: icon
                      // flies out and returns while a halo pulses (CSS).
                      sendLaunching && "composer-send-launch",
                    )}
                  >
                    <IconSend2 size={16} />
                  </button>
                )}
              </div>
            </div>
            </div>
          </div>
          {sessionProviderId === "antigravity-acp" &&
            !effectiveHideComposer &&
            !unloadComposer &&
            !(hasPendingPrompt && !composerPortalTarget) && (
              <AntigravityUsageBar
                sessionId={sessionId}
                sessionModel={sessionModel}
                isActive={isActive}
              />
            )}
          {/* Content-tag preview popover. Fixed-positioned to the clicked
              chip's top-right; rendered outside the composer container so
              it isn't clipped by overflow/border-radius. Anchored only while
              open AND we have a captured chip rect. */}
          {openTagId &&
            anchorRect &&
            (() => {
              const t = tags.find((x) => x.id === openTagId);
              return t ? (
                <TagPopover
                  tag={t}
                  anchorRect={anchorRect}
                  onClose={() => {
                    setOpenTagId(null);
                    setAnchorRect(null);
                  }}
                  onExpand={
                    t.kind === "paste" ? () => handleExpandTag(t.id) : undefined
                  }
                />
              ) : null;
            })()}
          {/* Inline @-mention picker (mounted only while open to avoid running
              Zustand subscriptions / filter work on every ChatPane render). */}
          {pickerKind === "mention" && (
            <FileMentionPicker
              open
              projectPath={projectPath}
              query={pickerQuery}
              anchorRect={pickerAnchor}
              mode="mention"
              botMode={isBotContact}
              bot={isBotContact ? activeBotContact : null}
              selectedBotProjectIds={selectedBotProjectIds}
              onPickBotProject={handlePickBotProject}
              selectedPeerBotIds={selectedPeerBotIds}
              onPickPeerBot={handlePickPeerBot}
              excludePaths={tags
                .filter((t) => t.kind === "file" && t.filePath)
                .map((t) => t.filePath as string)}
              onPick={handleMentionPick}
              onSelectPluginPrefix={handleSelectPluginPrefix}
              onPickPluginMention={handlePickPluginMention}
              onSelectWebhookNotifyPrefix={handleSelectWebhookNotifyPrefix}
              onPickWebhookNotify={handlePickWebhookNotify}
              onExitScopedMention={handleExitScopedMention}
              onClose={closeInlinePicker}
            />
          )}
          {/* Inline /-slash skill picker. Anchored above the textarea;
              selecting inserts `/name ` so the user can add arguments. */}
          {pickerKind === "slash" && (
            <SlashCommandPicker
              open
              query={pickerQuery}
              skills={skills}
              anchorRect={pickerAnchor}
              busy={sessionBusy}
              isBotSession={Boolean(activeBotContact)}
              onPickSkill={handleSlashPick}
              onPickCommand={handleBuiltInPick}
              onClose={() => setPickerKind(null)}
            />
          )}
          {/* "Add context" picker opened from the bottom-left + button.
              Multi-select; same project file source as @-mention. */}
          {attachPickerOpen && (
            <FileMentionPicker
              open
              projectPath={projectPath}
              query={attachPickerQuery}
              anchorRect={attachAnchor}
              mode="attach"
              excludePaths={tags
                .filter((t) => t.kind === "file" && t.filePath)
                .map((t) => t.filePath as string)}
              onPick={handleAttachPick}
              onPickMobileUpload={!isElectron ? () => void handlePickLocalFiles() : undefined}
              onClose={() => setAttachPickerOpen(false)}
            />
          )}
          {/* Historical-session reference picker opened from the + menu. */}
          {sessionRefPickerOpen && (
            <SessionReferencePicker
              open
              projectId={currentSession?.projectId ?? useSessionStore.getState().activeProjectId}
              currentSessionId={sessionId}
              anchorRect={sessionRefAnchor}
              excludeSessionIds={tags
                .filter((t) => t.kind === "session" && t.sessionMeta?.sessionId)
                .map((t) => t.sessionMeta!.sessionId)}
              onPick={handleSessionRefPick}
              onClose={() => setSessionRefPickerOpen(false)}
            />
          )}
        </div>
      </div>
      </ComposerPortal>

      {/* Retract (撤回) confirmation — two-step guard for a destructive,
          context-rewriting operation: the message AND every later turn are
          removed from both the view and the model's context (provider-native
          rewind in main). The warning keeps the file-changes boundary honest
          (「撤销本轮」 remains available until the rows carrying the cards are
          removed). */}
      {retractTarget != null && (
        <ConfirmDialog
          open
          title={t("chatStream.retract.title")}
          description={
            <div className="space-y-2 text-left">
              <p className="text-xs text-content">{t("chatStream.retract.scopeDesc")}</p>
              <p className="text-xs text-content-subtle">{t("chatStream.retract.warning")}</p>
            </div>
          }
          confirmText={t("chatStream.retract.confirm")}
          danger
          onOpenChange={(open) => {
            if (!open) setRetractTarget(null);
          }}
          onConfirm={() => {
            const target = retractTarget;
            setRetractTarget(null);
            if (!target) return;
            void (async () => {
              const ok = await retractMessage(sessionId, target.id);
              if (!ok) return;
              const text = userMessageText(target.blocks);
              const attachments = target.blocks.filter(
                (b): b is Extract<Block, { kind: "attachment" }> => b.kind === "attachment",
              );
              const images = target.blocks.filter(
                (b): b is Extract<Block, { kind: "image" }> => b.kind === "image" && !b.toolCallId,
              );
              applyDraftToComposer({
                idPrefix: `retract-${target.id}`,
                text,
                attachments,
                images,
              });
            })();
          }}
        />
      )}

      {forkTarget != null && (
        <ForkSessionDialog
          open
          onOpenChange={(open) => {
            if (!open) setForkTarget(null);
          }}
          sessionId={sessionId}
          messageId={forkTarget?.messageId}
          initialTitle={currentSession?.title}
          sourceProviderId={currentSession?.providerId}
          sourceWorktreePath={currentSession?.worktreePath}
        />
      )}
    </div>
    </StreamAnchorPauseContext.Provider>
  );
}
/** Lines of a user prompt visible before the bubble collapses behind the
 *  expand/collapse toggle. The clamp height itself is pure CSS
 *  (calc(n × --chat-md-leading × --chat-font-size)), so this constant is
 *  only documentation for the budget unless the CSS calc changes with it. */
const USER_MSG_VISIBLE_LINES = 5;
/** Shared empty block list for the user-message media/prose partition — a
 *  fresh `[]` per render would bust MessageBlocks' memo on assistant rows. */
const EMPTY_BLOCK_LIST: Block[] = [];
const EMPTY_IMAGE_BLOCK_LIST: Extract<Block, { kind: "image" }>[] = [];
/** Basename of a file path (handles / and \ separators). Mirrors the
 *  derivation in contentTag's makeFileTag preview, but WITHOUT the preview
 *  truncation — inline @-mention markers (issue #22) always carry the full
 *  file name, so the match must too. */
function fileBaseName(filePath: string): string {
  const segs = filePath.split(/[/\\]/);
  return segs[segs.length - 1] || filePath;
}
/** Test whether the prose contains the `@<name>` marker for a file. Uses the
 *  SAME boundary rule as Markdown's rehypeFileInline plugin (whole-name match
 *  with a trailing-character lookahead), so a card is only hidden from the
 *  stacked row when the pill that replaces it will actually render. */
function proseHasFileMarker(prose: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`@${escaped}(?![A-Za-z0-9_-])`).test(prose);
}
/** Stable empty shape for the inline @-mention computation (issue #22) —
 *  same stable-reference discipline as EMPTY_BLOCK_LIST. */
const EMPTY_INLINED_FILE_MENTIONS: {
  blocks: Block[];
  files: { name: string; filePath: string }[];
} = { blocks: [], files: [] };
/** User messages the reader manually expanded, by id — module-level so the
 *  choice survives LegendList cell remounts (scroll far away and back and
 *  the expanded prompt stays expanded; everything else re-collapses). */
const expandedUserMessages = new Set<string>();

/** One row in the stream, with role styling. The "You"/"Claude" labels
 *  were removed per design - alignment (user right, assistant left) and
 *  bubble styling carry the role signal. A copy button sits BELOW the
 *  message content - outside the user bubble's border so it doesn't read
 *  as part of the copied text and stays visually separate from the
 *  content area.
 *
 *  For assistant messages: the FIRST message of a turn shows a per-turn
 *  "开始 HH:MM:SS · 用时 12.3s" stat row ABOVE the content. The streaming
 *  tail (the last assistant message while a turn is running) shows a
 *  spinning loader at the bottom of the content.
 *
 *  User messages also get an edit button (pencil icon) next to copy when
 *  the session is idle. Clicking it swaps the bubble for an inline editor
 *  (see UserMessageEditor); submitting the editor truncates the session's
 *  history at this message and resends the edited prompt. */
const MessageRow = memo(function MessageRow({
  msg,
  isStreamingTail,
  liveTurn,
  isTurnTail,
  isTurnLead,
  beforeMap,
  canEdit,
  canRetract,
  isEditing,
  onStartEdit,
  onRetract,
  onFork,
  onScrollToTop,
  scrollToTopFallbackId,
  onSubmitEdit,
  onCancelEdit,
  onOpenPlan,
  hideTurnStat,
  leadingAvatar,
  tightTop,
  inWorkerRail,
  turnFooterMeta,
  turnFooterUsage,
  projectPath,
  originTask,
  onJumpToTaskLatest,
}: {
  msg: ChatMessage;
  isStreamingTail?: boolean;
  /** True when this row belongs to an actively streaming turn (drives
   *  incremental markdown rendering without duplicating the spine caret). */
  liveTurn?: boolean;
  isTurnTail?: boolean;
  /** Whether this user row opens a new turn following prior assistant output. */
  isTurnLead?: boolean;
  beforeMap?: BeforeContentMap;
  /** Whether the edit affordance should be shown (user message + idle). */
  canEdit?: boolean;
  /** Whether the retract (撤回) affordance should be shown — user message +
   *  idle + a revision-capable provider (the provider-native rewind is what
   *  makes a retract reach the model's context; without it the option stays
   *  hidden rather than silently desyncing view from context). */
  canRetract?: boolean;
  /** Whether THIS row is currently in inline-edit mode. */
  isEditing?: boolean;
  onStartEdit?: (msg: ChatMessage) => void;
  /** Open the retract confirmation dialog armed at this message. */
  onRetract?: (msg: ChatMessage) => void;
  /** Fork session starting up to this message. */
  onFork?: (msg: ChatMessage) => void;
  /** Scroll smoothly back to the top of this turn's response. */
  onScrollToTop?: (triggerEl: HTMLElement, fallbackMessageId?: string) => void;
  /** Stable message id passed to `onScrollToTop` so callers avoid inline
   *  arrow closures that defeat `MessageRow`'s `React.memo`. */
  scrollToTopFallbackId?: string;
  onSubmitEdit?: (
    msg: ChatMessage,
    newText: string,
    images: PromptImage[],
    attachments: Extract<Block, { kind: "attachment" }>[],
  ) => void;
  onCancelEdit?: () => void;
  /** Called when the user clicks an inline plan block - opens the plan in
   *  the editor column via openPlanDrawer. */
  onOpenPlan?: (plan: string) => void;
  /** Suppress the per-turn "开始 · 用时" stat row. */
  hideTurnStat?: boolean;
  /** Optional leading avatar rendered inside TurnStatRow (Bot contact chats). */
  leadingAvatar?: React.ReactNode;
  /** Tighten the row's top margin to the block-gap tier. */
  tightTop?: boolean;
  /** True when rendered inside `.bot-worker-rail` — suppresses outer top margin
   *  so the vertical 1.5px guide line stays continuous. */
  inWorkerRail?: boolean;
  /** Turn-level model + timing metadata rendered in the completed turn footer. */
  turnFooterMeta?: TurnMeta;
  /** Per-turn token usage breakdown rendered in the completed turn footer. */
  turnFooterUsage?: TurnUsageDetail | null;
  /** Project root for resolving file paths mentioned in the message text /
   *  shown on tool cards. Session-scoped so backgrounded tabs resolve to
   *  their own project. */
  projectPath?: string | null;
  /** Bot task thread originated by this user message (Scheme A reverse link). */
  originTask?: BotTaskThread | null;
  onJumpToTaskLatest?: (task: BotTaskThread, fromUserMsgId: string) => void;
}) {
  const { t } = useI18n();
  const isUser = msg.role === "user";
  // 方案A: only a JUST-SENT user bubble plays the slide-in-from-right
  // entrance. The freshness gate keeps the animation off history hydration
  // and LegendList scroll remounts (an old bubble re-mounting mid-scroll
  // must not flash); it is evaluated once per mount, which is exactly the
  // lifetime of the DOM node the animation runs on.
  const freshBubble = isUser && Date.now() - msg.createdAt < 2500;
  const copyText = useMemo(() => blocksToText(msg.blocks), [msg.blocks]);
  const turnFileOwner = useMemo(
    () => ({ sessionId: msg.sessionId, messageId: msg.id }),
    [msg.sessionId, msg.id],
  );
  // User-typed text renders through Markdown, which collapses single "\n"
  // soft breaks into spaces. Map the blocks so user text keeps its typed
  // line breaks visually (see preserveUserLineBreaks); assistant/tool text
  // keeps normal markdown semantics. Identity-stable when nothing changes,
  // so MessageBlocks' memoization still works.
  const renderBlocks = useMemo(() => {
    if (!isUser) return msg.blocks;
    let changed = false;
    const next = msg.blocks.map((b) => {
      if (b.kind !== "text") return b;
      const text = preserveUserLineBreaks(b.text);
      if (text === b.text) return b;
      changed = true;
      return { ...b, text };
    });
    return changed ? next : msg.blocks;
  }, [msg.blocks, isUser]);
  // Inline @-mention markers (issue #22): file cards whose `@<basename>`
  // marker is literally present in the prose are considered "already
  // inlined" — they leave the stacked media row, and the Markdown layer
  // renders their marker as an inline pill (hover shows the full path).
  // Cards whose marker is absent (messages sent before the setting existed,
  // or a manually deleted marker) keep the classic top card, so a reference
  // never silently disappears from the transcript.
  const inlineFileMention = useSessionStore((s) => s.inlineFileMention);
  const inlinedFileMentions = useMemo(() => {
    if (!isUser || !inlineFileMention) return EMPTY_INLINED_FILE_MENTIONS;
    let prose = "";
    for (const b of renderBlocks) {
      if (b.kind === "text") prose += b.text + "\n";
    }
    if (!prose) return EMPTY_INLINED_FILE_MENTIONS;
    const blocks: Block[] = [];
    const files: { name: string; filePath: string }[] = [];
    for (const b of renderBlocks) {
      if (b.kind !== "attachment" || b.attachmentKind !== "file" || !b.filePath) continue;
      const name = fileBaseName(b.filePath);
      if (name && proseHasFileMarker(prose, name)) {
        blocks.push(b);
        files.push({ name, filePath: b.filePath });
      }
    }
    return blocks.length > 0 ? { blocks, files } : EMPTY_INLINED_FILE_MENTIONS;
  }, [renderBlocks, isUser, inlineFileMention]);
  // Attachment cards (paste/file/quote) and user image thumbnails are
  // carved out of the 5-line fold: they always render in full above the prose,
  // outside the clamp. A cropped/masked card or thumbnail is unreadable, and
  // counting them would collapse every image/attachment-bearing prompt regardless of text length.
  // User messages are [attachment…, image…, text] (store block order), so
  // attachments and image thumbnails naturally keep their above-prose position.
  const userAttachmentBlocks = useMemo(
    () =>
      isUser
        ? renderBlocks.filter(
            (b) =>
              b.kind === "attachment" &&
              !inlinedFileMentions.blocks.includes(b),
          )
        : EMPTY_BLOCK_LIST,
    [renderBlocks, isUser, inlinedFileMentions],
  );
  const userImageBlocks = useMemo(
    () =>
      isUser
        ? renderBlocks.filter((b): b is Extract<Block, { kind: "image" }> => b.kind === "image")
        : EMPTY_IMAGE_BLOCK_LIST,
    [renderBlocks, isUser],
  );
  const userProseBlocks = useMemo(
    () =>
      isUser
        ? renderBlocks.filter((b) => b.kind !== "attachment" && b.kind !== "image")
        : EMPTY_BLOCK_LIST,
    [renderBlocks, isUser],
  );
  const [activeImageIdx, setActiveImageIdx] = useState<number | null>(null);
  const userMediaItems = useMemo<MediaItem[]>(
    () =>
      userImageBlocks.map((b) => ({
        kind: "image",
        src: `data:${b.mimeType};base64,${b.data}`,
        alt: t("chatStream.image.userImage"),
      })),
    [userImageBlocks, t],
  );
  // Only show the copy button on messages with real text content - i.e. the
  // model's substantive answer to the user. A single turn often produces
  // several assistant messages (pure thinking, pure tool_use, then the text
  // reply); copying is only meaningful for the text reply, so we gate on
  // the presence of a non-empty `text` block. Pure-tool / pure-thinking
  // messages have no copy button.
  const hasTextContent = msg.blocks.some((b) => b.kind === "text" && b.text.trim().length > 0);
  // User prompts always get a copy button (on hover). Assistant replies get one
  // ONLY on the turn's final assistant message (isTurnTail) - i.e. after the
  // turn has ended - so intermediate procedural messages stay clean and only
  // one copy affordance appears per completed turn. The button itself is
  // opacity-0 until the row is hovered (group-hover in CopyRow).
  const showCopy = isUser
    ? hasTextContent && !!copyText
    : hasTextContent && !!copyText && isTurnTail;
  // The edit button is only for user messages, only when idle, and only on
  // rows NOT currently being edited (the editor replaces the row).
  const showEdit = isUser && canEdit && !isEditing;
  // Retract sits next to edit on user rows (revision-capable providers only).
  const showRetract = isUser && !!canRetract && !isEditing;

  // ── User prompt overflow (5-line default, click to expand/collapse) ──
  // Long prompts clamp to a 5-line window with a bottom fade; clicking the
  // bubble expands it, clicking again collapses it. Interactive children
  // (file links, attachment/image buttons) and text-selection drags are
  // exempt — see onBubbleClick.
  const [userExpanded, setUserExpanded] = useState(() => isUser && expandedUserMessages.has(msg.id));
  const [userOverflow, setUserOverflow] = useState(false);
  const userContentRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (!isUser) return;
    const el = userContentRef.current;
    if (!el) return;
    // Overflow = PROSE-container height vs the 5-line budget — media blocks
    // (paste/file cards, image thumbnails) render above this element, outside
    // the clamp, so only genuinely long text folds. scrollHeight is the
    // content height regardless of the clamp, so the same comparison
    // works collapsed AND expanded (a remount while expanded — module-set
    // state — must still yield a verdict, or the collapse chip would never
    // appear). Budget mirrors the CSS calc on the clamp below: the prose
    // line-height comes from .chat-md (density-driven); `normal` on
    // non-markdown content falls back to fontSize × 1.5. The ResizeObserver
    // re-runs it when fonts/images/katex change the height after first
    // paint. Same trick as the code-block collapse in MessageBlocks.
    const measure = () => {
      const cs = getComputedStyle(el.querySelector(".chat-md") ?? el);
      const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.5;
      setUserOverflow(el.scrollHeight > lh * USER_MSG_VISIBLE_LINES + 1);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [isUser]);
  const toggleUserExpanded = useCallback(() => {
    setUserExpanded((prev) => {
      const next = !prev;
      if (next) expandedUserMessages.add(msg.id);
      else expandedUserMessages.delete(msg.id);
      return next;
    });
  }, [msg.id]);
  const onBubbleClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (!userOverflow) return;
      const target = e.target as HTMLElement | null;
      // Interactive children keep their own behavior (file links open files,
      // images open the lightbox); a selection drag ending on the bubble is
      // not a toggle click.
      if (target?.closest("a,button,input,textarea,select,[role='button']")) return;
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed) return;
      toggleUserExpanded();
    },
    [userOverflow, toggleUserExpanded],
  );

  // ── Inline edit mode ──
  // When editing, the normal bubble is replaced by an editor with a textarea
  // prefilled with the original typed text (attachment blocks are preserved
  // as-is; only the text portion is editable). Enter submits, Escape cancels.
  if (isUser && isEditing) {
    return (
      <div
        className={cn(
          "mb-4 flex justify-end",
          isTurnLead ? "mt-[var(--chat-row-gap-turn-lead)]" : "mt-5",
        )}
      >
        <div className="max-w-[85%] w-full">
          <UserMessageEditor
            msg={msg}
            onSubmit={(newText, images, atts) => onSubmitEdit?.(msg, newText, images, atts)}
            onCancel={() => onCancelEdit?.()}
          />
        </div>
      </div>
    );
  }

  if (
    msg.role === "system" &&
    msg.blocks.length === 1 &&
    msg.blocks[0]?.kind === "context-divider"
  ) {
    return (
      <div
        data-message-id={msg.id}
        className="my-5 flex select-none items-center gap-3 px-2"
      >
        <div className="h-px flex-1 bg-edge/70" />
        <span className="inline-flex items-center gap-1.5 rounded-full border border-edge/70 bg-surface-muted/60 px-3 py-1 text-[11px] text-content-muted">
          <IconSparkles size={11} className="shrink-0 text-content-subtle" />
          {t("bots.contact.contextDivider")}
        </span>
        <div className="h-px flex-1 bg-edge/70" />
      </div>
    );
  }

  if (
    msg.role === "system" &&
    msg.blocks.length === 1 &&
    msg.blocks[0]?.kind === "bot-worker"
  ) {
    return (
      <div data-message-id={msg.id}>
        <BotWorkerCard card={msg.blocks[0]} inRail={inWorkerRail} />
      </div>
    );
  }

  if (
    msg.role === "system" &&
    msg.blocks.length === 1 &&
    msg.blocks[0]?.kind === "bot-delegation"
  ) {
    return (
      <div data-message-id={msg.id}>
        <BotDelegationCard card={msg.blocks[0]} />
      </div>
    );
  }

  return (
    <div
      // Bookmark anchor: the selection toolbar resolves the message a text
      // selection belongs to by walking up from the selection's anchor node
      // to this attribute; jump-to-bookmark uses it to flash the row after
      // scrolling. Static per row — no effect on the memo shallow-compare.
      data-message-id={msg.id}
      className={cn(
        "group",
        // Vertical rhythm is driven by the chat-density CSS vars (see
        // styles.css). User rows that lead a new turn get a generous
        // breathing room (--chat-row-gap-turn-lead, ~100px) from prior assistant
        // output; ordinary user rows use --chat-row-gap-user.
        isUser
          ? isTurnLead
            ? "mt-[var(--chat-row-gap-turn-lead)] flex justify-end"
            : "mt-[var(--chat-row-gap-user)] flex justify-end"
          : inWorkerRail
            ? "mt-0"
            : tightTop
              ? "mt-[var(--chat-block-gap)]"
              : "mt-[var(--chat-row-gap-assistant)]",
      )}
    >
      <div className={isUser ? "max-w-[85%] min-w-0" : "w-full min-w-0"}>
        {/* Per-turn stat row - only on the first assistant message of a
            turn (the one carrying turnMeta), and not suppressed by a parent
            TurnPanel (hideTurnStat). Sits above the content. */}
        {!isUser && msg.turnMeta && !hideTurnStat && (
          <TurnStatRow meta={msg.turnMeta} leadingAvatar={leadingAvatar} />
        )}
        <div
          // User messages get a native tooltip showing the full send date-time
          // on hover (assistant messages have no createdAt tooltip - the
          // per-turn stat row already shows timing).
          // .user-bubble-fill (not bg-userBubble/<alpha>): the tint strength
          // must differ per theme — 15% over white is visible, over the
          // near-black dark surface it isn't (see --user-bubble-alpha).
          // 方案A: directional corner radii (tight bottom-right corner points
          // at the sender) + the freshness-gated slide-in above.
          // `relative` anchors the collapsed-state expand pill.
          title={isUser ? fmtFullDateTime(msg.createdAt) : undefined}
          onClick={isUser && userOverflow ? onBubbleClick : undefined}
          className={
            isUser
              ? "relative user-bubble-fill overflow-hidden rounded-[13px_13px_5px_13px] px-3 py-2 text-content [font-size:var(--chat-font-size)]" +
                (freshBubble ? " chat-bubble-in" : "") +
                (userOverflow ? " cursor-pointer" : "")
              : "text-content [font-size:var(--chat-font-size)]"
          }
        >
          {/* Collapse clamp — PROSE ONLY. Media blocks (paste/file/quote
              cards, image thumbnails) render above in full: a masked card
              or thumbnail is unreadable, and their height would eat the
              5-line text budget. The mask fades the cut instead of a hard
              edge (works over the tinted bubble, unlike a surface-colored
              gradient). Assistant rows keep the single unwrapped container. */}
          {isUser ? (
            <>
              {userAttachmentBlocks.length > 0 && (
                <div
                  className={cn(
                    "relative",
                    (userImageBlocks.length > 0 || userProseBlocks.length > 0) &&
                      "mb-[var(--chat-block-gap)]",
                  )}
                >
                  <MessageBlocks
                    blocks={userAttachmentBlocks}
                    beforeMap={beforeMap}
                    isStreamingTail={isStreamingTail}
                    onOpenPlan={onOpenPlan}
                    projectPath={projectPath}
                  />
                </div>
              )}
              {userImageBlocks.length > 0 && (
                <div
                  className={cn(
                    "relative flex flex-wrap items-center gap-1.5",
                    userProseBlocks.length > 0 && "mb-[var(--chat-block-gap)]",
                  )}
                >
                  {/* Same compact tile geometry as the composer's pending-image
                      strip — what you attach is what you see after sending.
                      Inline painting goes through the shared canvas-downscaled
                      thumb (useMediaThumbSrc inside MediaThumbImage); full-res
                      stays one lightbox click away. */}
                  {userImageBlocks.map((b, i) => (
                    <button
                      key={i}
                      type="button"
                      onClick={() => setActiveImageIdx(i)}
                      title={t("chat.imageN", { n: i + 1 })}
                      className="group relative block h-14 w-14 shrink-0 overflow-hidden rounded-lg border border-edge bg-surface shadow-xs transition-shadow hover:shadow-md"
                    >
                      <MediaThumbImage block={b} />
                      <span
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-0 hidden items-center justify-center bg-black/35 text-white group-hover:flex"
                      >
                        <IconArrowsMaximize size={14} />
                      </span>
                    </button>
                  ))}
                  {activeImageIdx !== null && (
                    <MediaLightbox
                      items={userMediaItems}
                      index={activeImageIdx}
                      onNavigate={setActiveImageIdx}
                      onClose={() => setActiveImageIdx(null)}
                    />
                  )}
                </div>
              )}
              {userProseBlocks.length > 0 && (
                <div
                  ref={userContentRef}
                  className="relative"
                  style={
                    userOverflow && !userExpanded
                      ? {
                          maxHeight: `calc(${USER_MSG_VISIBLE_LINES} * var(--chat-md-leading) * var(--chat-font-size))`,
                          overflow: "hidden",
                          WebkitMaskImage: "linear-gradient(to bottom, black calc(100% - 2.25em), transparent)",
                          maskImage: "linear-gradient(to bottom, black calc(100% - 2.25em), transparent)",
                        }
                      : undefined
                  }
                >
                  <MessageBlocks blocks={userProseBlocks} beforeMap={beforeMap} isStreamingTail={isStreamingTail} onOpenPlan={onOpenPlan} projectPath={projectPath} inlineFiles={inlinedFileMentions.files} />
                </div>
              )}
            </>
          ) : (
            <div className="relative">
              <TurnFileOwnerContext.Provider value={turnFileOwner}>
                <MessageBlocks blocks={renderBlocks} beforeMap={beforeMap} isStreamingTail={isStreamingTail} liveTurn={liveTurn} onOpenPlan={onOpenPlan} projectPath={projectPath} />
              </TurnFileOwnerContext.Provider>
              {/* Streaming loader fallback — only shown when the tail block does
                  not already render Markdown's inline `.chat-streaming-tail`
                  caret (e.g. empty message or trailing tool/thinking card). */}
              {isStreamingTail &&
                !(
                  renderBlocks[renderBlocks.length - 1]?.kind === "text" &&
                  (renderBlocks[renderBlocks.length - 1] as Extract<Block, { kind: "text" }>).text.trim().length > 0
                ) && (
                <div className="mt-1.5 flex items-center gap-1.5">
                  <IconLoader2 size={12} className="animate-spin text-accent" />
                </div>
              )}
            </div>
          )}
          {/* Expand/collapse affordances — mirror the code-block collapse
              pills in MessageBlocks so both fold surfaces read alike. */}
          {isUser && userOverflow && (
            userExpanded ? (
              <div className="mt-1 flex justify-end">
                <button
                  type="button"
                  onClick={toggleUserExpanded}
                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-content-subtle transition-colors hover:bg-surface-hover/60 hover:text-content-muted [font-size:var(--chat-fs-xxs)]"
                  title={t("chatStream.userMsg.collapse")}
                >
                  <IconChevronUp size={10} /> {t("chatStream.userMsg.collapse")}
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={toggleUserExpanded}
                className="absolute bottom-1.5 left-1/2 inline-flex -translate-x-1/2 items-center gap-1 rounded-full border border-edge bg-surface px-2.5 py-0.5 text-content-muted shadow-sm transition-colors hover:bg-surface-hover hover:text-content [font-size:var(--chat-fs-xxs)]"
                title={t("chatStream.userMsg.expand")}
              >
                <IconChevronDown size={12} /> {t("chatStream.userMsg.expand")}
              </button>
            )
          )}
        </div>
        {/* Action row BELOW the content bubble - outside its border.
            User rows keep the compact right-aligned hover icon strip;
            completed assistant turns render an editorial split footer (方案 C):
            labeled actions on the left, monochrome model · duration · tokens on the right. */}
        {(() => {
          if (isUser) {
            const canJumpLatest = Boolean(
              originTask && originTask.latestReportMessageId && onJumpToTaskLatest,
            );
            if (!showCopy && !showEdit && !showRetract && !canJumpLatest) return null;
            return (
              <div className="mt-1.5 flex items-center justify-end gap-2">
                {canJumpLatest && originTask && onJumpToTaskLatest && (
                  <button
                    type="button"
                    onClick={() => onJumpToTaskLatest(originTask, msg.id)}
                    className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] text-content-subtle transition-colors hover:bg-surface-hover/70 hover:text-content"
                  >
                    <IconArrowDown size={10.5} className="shrink-0 opacity-75" />
                    <span>
                      {originTask.reportCount > 1
                        ? t("bots.replyQuote.jumpToLatestReportCount", { n: originTask.reportCount })
                        : t("bots.replyQuote.jumpToLatestReport")}
                    </span>
                  </button>
                )}
                {(showCopy || showEdit || showRetract) && (
                  <div
                    className={cn(
                      "flex items-center transition-opacity",
                      isElectron
                        ? "gap-0.5 opacity-0 group-hover:opacity-100"
                        : "gap-1.5 opacity-75",
                    )}
                  >
                    {showCopy && <CopyButton text={copyText} />}
                    {showCopy && onFork && (
                      <button
                        type="button"
                        onClick={() => onFork(msg)}
                        title={t("chatStream.fork.buttonTooltip")}
                        aria-label={t("chatStream.fork.buttonTooltip")}
                        className={cn(
                          "inline-flex items-center justify-center rounded text-[10px] text-content-subtle transition-colors hover:bg-surface-hover hover:text-content-muted",
                          isElectron ? "px-1 py-0.5" : "h-7 w-7 active:bg-surface-hover",
                        )}
                      >
                        <IconGitFork size={isElectron ? 12 : 14} />
                      </button>
                    )}
                    {showEdit && (
                      <button
                        type="button"
                        onClick={() => onStartEdit?.(msg)}
                        title={t("common.edit")}
                        aria-label={t("common.edit")}
                        className={cn(
                          "inline-flex items-center justify-center rounded text-[10px] text-content-subtle transition-colors hover:bg-surface-hover hover:text-content-muted",
                          isElectron ? "px-1 py-0.5" : "h-7 w-7 active:bg-surface-hover",
                        )}
                      >
                        <IconPencil size={isElectron ? 12 : 14} />
                      </button>
                    )}
                    {showRetract && (
                      <button
                        type="button"
                        onClick={() => onRetract?.(msg)}
                        title={t("chatStream.retract.button")}
                        aria-label={t("chatStream.retract.button")}
                        className={cn(
                          "inline-flex items-center justify-center rounded text-[10px] text-content-subtle transition-colors hover:bg-danger/10 hover:text-danger",
                          isElectron ? "px-1 py-0.5" : "h-7 w-7 active:bg-danger/10",
                        )}
                      >
                        <IconArrowBackUp size={isElectron ? 12 : 14} />
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          }

          const footerMeta = isTurnTail ? (turnFooterMeta ?? msg.turnMeta) : undefined;
          const footerUsage = isTurnTail ? turnFooterUsage : undefined;
          const showFooterMeta =
            (!!footerMeta &&
              (!!modelDisplayName(footerMeta.model) || footerMeta.endedAt !== undefined)) ||
            footerUsage != null;
          if (!showCopy && !showFooterMeta && !onScrollToTop) return null;

          return (
            <div
              className={cn(
                "mt-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 border-t border-edge/25 pt-2 transition-opacity",
                isElectron ? "opacity-70 group-hover:opacity-100" : "opacity-85",
              )}
            >
              {(showCopy || onScrollToTop) && (
                <div className="-ml-1.5 inline-flex items-center gap-1">
                  {showCopy && <CopyButton text={copyText} labeled />}
                  {showCopy && <WebhookPushButton markdown={copyText} labeled={isElectron} />}
                  {showCopy && onFork && (
                    <button
                      type="button"
                      onClick={() => onFork(msg)}
                      title={t("chatStream.fork.buttonTooltip")}
                      aria-label={t("chatStream.fork.buttonTooltip")}
                      className={cn(
                        "inline-flex items-center justify-center rounded-md text-content-subtle transition-colors hover:bg-surface-hover hover:text-content",
                        isElectron
                          ? "h-6 gap-1 px-1.5 text-[11.5px]"
                          : "h-7 w-7 active:bg-surface-hover",
                      )}
                    >
                      <IconGitFork size={isElectron ? 13.5 : 14} />
                      {isElectron && <span>{t("chatStream.fork.button")}</span>}
                    </button>
                  )}
                  {onScrollToTop && (
                    <button
                      type="button"
                      onClick={(e) => onScrollToTop(e.currentTarget, scrollToTopFallbackId)}
                      title={t("chatStream.backToTurnTopTooltip")}
                      aria-label={t("chatStream.backToTurnTopTooltip")}
                      className={cn(
                        "inline-flex items-center justify-center rounded-md text-content-subtle transition-colors hover:bg-surface-hover hover:text-content",
                        isElectron
                          ? "h-6 gap-1 px-1.5 text-[11.5px]"
                          : "h-7 w-7 active:bg-surface-hover",
                      )}
                    >
                      <IconArrowUp size={isElectron ? 13.5 : 14} />
                      {isElectron && <span>{t("chatStream.backToTurnTop")}</span>}
                    </button>
                  )}
                </div>
              )}
              {showFooterMeta && (
                <TurnFooterMeta
                  meta={footerMeta}
                  usage={footerUsage}
                  className="ml-auto"
                />
              )}
            </div>
          );
        })()}
      </div>
    </div>
  );
});
export { MessageRow };

/** Flatten a message's blocks into the plain-text payload that the copy
 *  button yields. text→text, thinking→quoted, tool_use→summary, errors
 *  skipped. Keeps copy output predictable for both user prompts and
 *  assistant replies. Model-emitted file citations (`::zcode-file-citation{…}`)
 *  become the paths they name — markup on a clipboard helps nobody. */
function blocksToText(blocks: Block[]): string {
  const out: string[] = [];
  for (const b of blocks) {
    if (b.kind === "text") {
      out.push(flattenFileCitations(b.text));
    } else if (b.kind === "thinking") {
      const t = flattenFileCitations(b.text).trim();
      if (t) out.push(`> ${t.replace(/\n/g, "\n> ")}`);
    } else if (b.kind === "attachment") {
      // Mirror the composer's delimited format so copied output matches
      // what was actually sent to the model.
      out.push(`--- pasted content (${b.content.length} chars) ---\n${b.content}\n--- end ---`);
    }
    // tool_use and error blocks are intentionally omitted — they're
    // procedural UI, not part of the conversational payload to copy.
  }
  return out.join("\n\n").trim();
}

function CopyButton({ text, labeled = false }: { text: string; labeled?: boolean }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const onCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // clipboard may be unavailable (sandbox); silently no-op so the
      // message stream stays usable.
    }
  };
  if (labeled) {
    return (
      <button
        type="button"
        onClick={onCopy}
        title={copied ? t("common.copied") : t("common.copy")}
        aria-label={copied ? t("common.copied") : t("common.copy")}
        className={cn(
          "inline-flex items-center justify-center rounded-md transition-colors hover:bg-surface-hover",
          copied ? "text-accent" : "text-content-subtle hover:text-content",
          isElectron
            ? "h-6 gap-1 px-1.5 text-[11.5px]"
            : "h-7 w-7 active:bg-surface-hover",
        )}
      >
        {copied ? (
          <IconCheck size={isElectron ? 13.5 : 14} />
        ) : (
          <IconCopy size={isElectron ? 13.5 : 14} />
        )}
        {isElectron && <span>{copied ? t("common.copied") : t("common.copy")}</span>}
      </button>
    );
  }
  return (
    <button
      type="button"
      onClick={onCopy}
      title={t("common.copy")}
      aria-label={t("common.copy")}
      className={cn(
        "inline-flex items-center justify-center rounded text-[10px] text-content-subtle transition-colors hover:bg-surface-hover hover:text-content-muted",
        isElectron ? "px-1 py-0.5" : "h-7 w-7 active:bg-surface-hover",
      )}
    >
      {copied ? (
        <IconCheck size={isElectron ? 12 : 14} className="text-accent" />
      ) : (
        <IconCopy size={isElectron ? 12 : 14} />
      )}
    </button>
  );
}

/** Extract just the typed text from a user message's blocks (the `text`
 *  block content). Attachment blocks are skipped - they're edited as
 *  preserved attachments, not as editable text. Used to prefill the inline
 *  editor with the user's original wording. */
function userMessageText(blocks: Block[]): string {
  for (const b of blocks) {
    if (b.kind === "text") return b.text;
  }
  return "";
}

/** Narrow the inline editor's editable image list down to the shape the store
 *  re-sends (same mimeType cast the store applies when preserving blocks). */
function toPromptImages(
  images: { id: string; data: string; mimeType: string }[],
): PromptImage[] {
  return images.map(({ data, mimeType }) => ({
    data,
    mimeType: mimeType as PromptImage["mimeType"],
  }));
}

/** Inline editor that replaces a user message bubble when the user clicks
 *  the edit pencil. Renders a textarea prefilled with the original typed
 *  text (attachment blocks are shown as read-only chips above it, matching
 *  the composer's chip-above-textarea layout). The message's image blocks
 *  are shown as composer-style thumbnails with hover-remove buttons so the
 *  user can see and delete them before resending. Enter submits the edit
 *  (truncating the session history at this message and resending), Escape
 *  cancels back to the read-only view. */
function UserMessageEditor({
  msg,
  onSubmit,
  onCancel,
}: {
  msg: ChatMessage;
  onSubmit: (
    newText: string,
    images: PromptImage[],
    attachments: Extract<Block, { kind: "attachment" }>[],
  ) => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const initialText = useMemo(() => userMessageText(msg.blocks), [msg.blocks]);
  const [text, setText] = useState(initialText);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // Local editable copy of the message's attachment cards — the surviving
  // list is re-sent on submit (hover × removes a card; an emptied list drops
  // the attachments from the resent turn). Ids give the chips stable keys.
  const [atts, setAtts] = useState<{ id: string; block: Extract<Block, { kind: "attachment" }> }[]>(() =>
    msg.blocks
      .filter((b): b is Extract<Block, { kind: "attachment" }> => b.kind === "attachment")
      .map((b, i) => ({ id: `edit-att-${msg.id}-${i}`, block: b })),
  );
  // Local editable copy of the message's image blocks — the surviving list is
  // re-sent verbatim on submit (an emptied list drops the images from the
  // resent turn). Ids exist only to give the thumbnails stable React keys.
  const [images, setImages] = useState<{ id: string; data: string; mimeType: string }[]>(() =>
    msg.blocks
      .filter((b): b is Extract<Block, { kind: "image" }> => b.kind === "image")
      .map((b, i) => ({
        id: `edit-img-${msg.id}-${i}`,
        data: b.data,
        mimeType: b.mimeType,
      })),
  );
  const [previewImageIdx, setPreviewImageIdx] = useState<number | null>(null);
  const editImageMediaItems = useMemo<MediaItem[]>(
    () =>
      images.map((img, i) => ({
        kind: "image",
        src: `data:${img.mimeType};base64,${img.data}`,
        alt: t("chat.imageN", { n: i + 1 }),
      })),
    [images, t],
  );

  // Focus + auto-resize on mount.
  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.focus();
    // Place the cursor at the end so the user can immediately append/correct.
    ta.setSelectionRange(ta.value.length, ta.value.length);
    ta.style.height = "auto";
    ta.style.height = `${ta.scrollHeight}px`;
  }, []);

  const handleChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setText(e.target.value);
    const ta = e.target;
    ta.style.height = "auto";
    ta.style.height = `${ta.scrollHeight}px`;
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      const trimmed = text.trim();
      if (trimmed) onSubmit(trimmed, toPromptImages(images), atts.map((a) => a.block));
    } else if (e.key === "Escape") {
      e.preventDefault();
      onCancel();
    }
  };

  const canSubmit = text.trim().length > 0;

  return (
    <div className="user-bubble-fill rounded-lg border border-edge/80 focus-within:border-accent/60 focus-within:ring-1 focus-within:ring-accent/30 px-3 py-2 [font-size:var(--chat-font-size)] transition-all">
      {/* Attachment chips — REMOVABLE in edit mode (hover × drops the card
          from the resent turn). Same wrapping strip as the sent bubble. */}
      {atts.length > 0 && (
        <div className="mb-2 flex flex-wrap gap-1.5">
          {atts.map((att) => {
            const isFile = att.block.attachmentKind === "file";
            const isImage = isFile && !!att.block.filePath && isImageFilePath(att.block.filePath);
            return (
              <span
                key={att.id}
                className="inline-flex items-center gap-1.5 rounded-lg border border-edge/70 bg-surface-card py-0.5 pl-2 pr-1 text-[11px] text-content shadow-2xs transition-all hover:bg-surface-hover/80 hover:border-edge"
                title={att.block.filePath ?? att.block.preview}
              >
                {isFile ? (
                  isImage ? (
                    <IconPhoto size={12} className="shrink-0 text-violet-500 opacity-90" />
                  ) : (
                    <IconFile size={12} className="shrink-0 text-blue-500 opacity-90" />
                  )
                ) : (
                  <IconClipboard size={12} className="shrink-0 text-emerald-500 opacity-90" />
                )}
                <span className="max-w-[14rem] truncate font-medium text-content">{att.block.preview}</span>
                <button
                  type="button"
                  onClick={() => setAtts((prev) => prev.filter((p) => p.id !== att.id))}
                  aria-label={t("chat.removeAttachmentName", { name: att.block.preview })}
                  title={t("chat.removeAttachmentName", { name: att.block.preview })}
                  className="inline-flex h-4 w-4 items-center justify-center rounded text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
                >
                  <IconX size={10} />
                </button>
              </span>
            );
          })}
        </div>
      )}
      {/* Image thumbnails - same visual treatment as the composer's pending
          image strip (h-14 squares, hover-revealed X to remove). */}
      {images.length > 0 && (
        <div className="mb-2 flex flex-wrap gap-1.5">
          {images.map((img, i) => (
            <div
              key={img.id}
              className="group relative h-14 w-14 shrink-0 overflow-hidden rounded-lg border border-edge bg-surface shadow-xs transition-shadow hover:shadow-md"
            >
              <button
                type="button"
                onClick={() => setPreviewImageIdx(i)}
                title={t("chat.imageN", { n: i + 1 })}
                aria-label={t("chat.imageN", { n: i + 1 })}
                className="block h-full w-full cursor-zoom-in"
              >
                <img
                  src={`data:${img.mimeType};base64,${img.data}`}
                  alt={t("chat.imageN", { n: i + 1 })}
                  draggable={false}
                  className="h-full w-full object-cover"
                />
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 hidden items-center justify-center bg-black/35 text-white group-hover:flex"
                >
                  <IconArrowsMaximize size={14} />
                </span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setImages((prev) => prev.filter((p) => p.id !== img.id));
                  setPreviewImageIdx(null);
                }}
                aria-label={t("chat.removeImageN", { n: i + 1 })}
                className={cn(
                  "absolute right-0.5 top-0.5 z-10 items-center justify-center rounded-full bg-black/70 text-white transition-colors hover:bg-black/85",
                  isElectron ? "hidden h-5 w-5 group-hover:flex" : "flex h-6 w-6",
                )}
              >
                <IconX size={12} />
              </button>
            </div>
          ))}
          {previewImageIdx !== null && previewImageIdx < editImageMediaItems.length && (
            <MediaLightbox
              items={editImageMediaItems}
              index={previewImageIdx}
              onNavigate={setPreviewImageIdx}
              onClose={() => setPreviewImageIdx(null)}
            />
          )}
        </div>
      )}
      <textarea
        ref={textareaRef}
        value={text}
        onChange={handleChange}
        onKeyDown={handleKeyDown}
        rows={1}
        className="w-full resize-none border-0 bg-transparent text-content outline-none placeholder:text-content-subtle"
        style={{ minHeight: "1.5em" }}
      />
      <div className="mt-2 flex items-center justify-end gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="rounded px-2 py-1 text-[11px] text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
        >
          {t("common.cancel")}
        </button>
        <button
          type="button"
          onClick={() => canSubmit && onSubmit(text.trim(), toPromptImages(images), atts.map((a) => a.block))}
          disabled={!canSubmit}
          className={cn(
            "inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] transition-colors",
            canSubmit
              ? "bg-accent text-white hover:bg-accent/90"
              : "cursor-not-allowed bg-surface-hover text-content-subtle",
          )}
        >
          <IconSend2 size={12} />
          {t("chat.send")}
        </button>
      </div>
    </div>
  );
}

export type { Block };
