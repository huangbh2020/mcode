/**
 * Pure task-thread graph derivation for Bot contact sessions (Scheme B:
 * task color lanes + sticky focus strip + focus lens + origin-prompt jump).
 *
 * Works seamlessly on BOTH:
 *  - Newly dispatched tasks carrying explicit `originUserMessageId` /
 *    `originPromptSnippet` from the main process, AND
 *  - Historical Bot sessions persisted before those fields existed (by walking
 *    the transcript and linking each Worker/Delegation card back to its
 *    nearest preceding user message and threading subsequent `turnMeta.replyTo`
 *    report turns onto the same task).
 */
import type { TurnReplyQuote } from "@contracts/runtime";
import type { Block, ChatMessage } from "@renderer/stores/sessionStore.js";

export type BotTaskStatus = "approval" | "running" | "done" | "failed" | "interrupted";

export interface BotTaskThread {
  /** Stable task key inside this session (`originUserMessageId` when anchored
   *  to a user prompt, otherwise `child:<childSessionId>`). */
  id: string;
  /** 1-based display sequence (`#T1`, `#T2`, …). */
  seq: number;
  /** Index into `--git-lane-0`..`--git-lane-4`. */
  laneIndex: number;
  /** Originating user prompt message id in this Bot session, if any. */
  originUserMessageId: string | null;
  /** Full plain text of the user's originating prompt (for Hover preview). */
  originPromptFull: string;
  /** Single-line compact excerpt of the user's originating prompt. */
  originPromptSnippet: string;
  /** Timestamp of the originating prompt (or first card if system-initiated). */
  originCreatedAt: number;
  /** Primary descriptive title (from first Worker/Delegation card). */
  title: string;
  /** Compact title for sticky strip pills. */
  shortTitle: string;
  projectName?: string;
  modelLabel?: string;
  status: BotTaskStatus;
  workerSessionIds: string[];
  delegationSessionIds: string[];
  cardMessageIds: string[];
  /** Opener message ids of Bot report turns referencing this task. */
  reportMessageIds: string[];
  latestReportMessageId: string | null;
  reportCount: number;
  /** Every message id in this session belonging to this task thread. */
  messageIds: Set<string>;
}

export interface BotTaskGraph {
  tasks: BotTaskThread[];
  byId: Map<string, BotTaskThread>;
  byOriginUserMessageId: Map<string, BotTaskThread>;
  byCardMessageId: Map<string, BotTaskThread>;
  byChildSessionId: Map<string, BotTaskThread>;
  messageTaskIds: Map<string, string[]>;
  /** Maps an assistant turn opener's `turnMeta.startedAt` → task ids so pure-tool
   *  `turnGroup` rows (whose `textMsgs` may be empty) still resolve their task. */
  turnStartedAtTaskIds: Map<number, string[]>;
  primaryTaskForMessage: (msgId: string) => BotTaskThread | null;
  resolveQuoteTask: (quote: TurnReplyQuote) => BotTaskThread | null;
}

const SNIPPET_MAX = 140;
const SHORT_TITLE_MAX = 18;
const LANE_COUNT = 5;

export function taskLaneVar(laneIndex: number): string {
  const idx = ((laneIndex % LANE_COUNT) + LANE_COUNT) % LANE_COUNT;
  return `--git-lane-${idx}`;
}

export function taskLaneRgb(laneIndex: number, alpha?: number): string {
  const v = taskLaneVar(laneIndex);
  return alpha === undefined ? `rgb(var(${v}))` : `rgb(var(${v}) / ${alpha})`;
}

function extractPlainText(blocks: readonly Block[]): string {
  const out: string[] = [];
  for (const b of blocks) {
    if (b.kind === "text" && b.text.trim()) {
      out.push(b.text.trim());
    } else if (b.kind === "attachment" && b.preview.trim()) {
      out.push(b.preview.trim());
    }
  }
  return out.join("\n").trim();
}

function toOneLineSnippet(raw: string, maxLen = SNIPPET_MAX): string {
  const compact = raw.replace(/\s+/g, " ").trim();
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, maxLen - 1)}…`;
}

function statusPriority(s: BotTaskStatus): number {
  switch (s) {
    case "approval":
      return 5;
    case "running":
      return 4;
    case "failed":
      return 3;
    case "interrupted":
      return 2;
    case "done":
      return 1;
  }
}

function mergeTaskStatus(current: BotTaskStatus | null, incoming: BotTaskStatus): BotTaskStatus {
  if (!current) return incoming;
  return statusPriority(incoming) > statusPriority(current) ? incoming : current;
}

function mapCardStatus(
  status: "running" | "completed" | "failed" | "interrupted",
  awaitingApproval: boolean,
): BotTaskStatus {
  if (awaitingApproval) return "approval";
  if (status === "completed") return "done";
  return status;
}

export const EMPTY_BOT_TASK_GRAPH: BotTaskGraph = {
  tasks: [],
  byId: new Map(),
  byOriginUserMessageId: new Map(),
  byCardMessageId: new Map(),
  byChildSessionId: new Map(),
  messageTaskIds: new Map(),
  turnStartedAtTaskIds: new Map(),
  primaryTaskForMessage: () => null,
  resolveQuoteTask: () => null,
};

/**
 * Derive the complete multi-task thread graph for a Bot contact session.
 * Returns `EMPTY_BOT_TASK_GRAPH` immediately when no non-init Worker or
 * Delegation cards exist in the session.
 */
export function buildBotTaskGraph(
  messages: readonly ChatMessage[],
  awaitingSessionIds?: ReadonlySet<string>,
  runningTurnReplyTo?: readonly TurnReplyQuote[],
): BotTaskGraph {
  if (messages.length === 0) return EMPTY_BOT_TASK_GRAPH;

  const userMessagesById = new Map<string, ChatMessage>();
  for (const m of messages) {
    if (m.role === "user") userMessagesById.set(m.id, m);
  }

  const tasks: BotTaskThread[] = [];
  const byId = new Map<string, BotTaskThread>();
  const byOriginUserMessageId = new Map<string, BotTaskThread>();
  const byCardMessageId = new Map<string, BotTaskThread>();
  const byChildSessionId = new Map<string, BotTaskThread>();
  const messageTaskIds = new Map<string, string[]>();
  const turnStartedAtTaskIds = new Map<number, string[]>();
  const msgById = new Map<string, ChatMessage>();
  for (const m of messages) msgById.set(m.id, m);

  const attachMsgToTask = (msgId: string, task: BotTaskThread) => {
    task.messageIds.add(msgId);
    const list = messageTaskIds.get(msgId);
    if (!list) {
      messageTaskIds.set(msgId, [task.id]);
    } else if (!list.includes(task.id)) {
      list.push(task.id);
    }
    const msg = msgById.get(msgId);
    const startedAt = msg?.turnMeta?.startedAt;
    if (startedAt !== undefined) {
      const tList = turnStartedAtTaskIds.get(startedAt);
      if (!tList) {
        turnStartedAtTaskIds.set(startedAt, [task.id]);
      } else if (!tList.includes(task.id)) {
        tList.push(task.id);
      }
    }
  };

  const ensureTask = (params: {
    originUserMsg: ChatMessage | null;
    explicitOriginId?: string;
    explicitOriginSnippet?: string;
    childSessionId: string;
    title: string;
    projectName?: string;
    modelLabel?: string;
    createdAt: number;
  }): BotTaskThread => {
    const existingByChild = byChildSessionId.get(params.childSessionId);
    if (existingByChild) return existingByChild;

    const resolvedOriginId = params.explicitOriginId ?? params.originUserMsg?.id ?? null;
    if (resolvedOriginId) {
      const existingByOrigin = byOriginUserMessageId.get(resolvedOriginId);
      if (existingByOrigin) return existingByOrigin;
    }

    const taskKey = resolvedOriginId ?? `child:${params.childSessionId}`;
    const existingById = byId.get(taskKey);
    if (existingById) return existingById;

    const originMsg =
      (resolvedOriginId ? userMessagesById.get(resolvedOriginId) : undefined) ??
      params.originUserMsg ??
      null;
    const originFull = originMsg
      ? extractPlainText(originMsg.blocks)
      : (params.explicitOriginSnippet ?? "");
    const originSnippet =
      toOneLineSnippet(originFull) ||
      toOneLineSnippet(params.explicitOriginSnippet ?? "") ||
      toOneLineSnippet(params.title);

    const seq = tasks.length + 1;
    const task: BotTaskThread = {
      id: taskKey,
      seq,
      laneIndex: (seq - 1) % LANE_COUNT,
      originUserMessageId: originMsg?.id ?? resolvedOriginId,
      originPromptFull: originFull || params.explicitOriginSnippet || params.title,
      originPromptSnippet: originSnippet,
      originCreatedAt: originMsg?.createdAt ?? params.createdAt,
      title: params.title,
      shortTitle: toOneLineSnippet(params.title || originSnippet, SHORT_TITLE_MAX),
      projectName: params.projectName,
      modelLabel: params.modelLabel,
      status: "done",
      workerSessionIds: [],
      delegationSessionIds: [],
      cardMessageIds: [],
      reportMessageIds: [],
      latestReportMessageId: null,
      reportCount: 0,
      messageIds: new Set(),
    };

    tasks.push(task);
    byId.set(task.id, task);
    if (task.originUserMessageId) {
      byOriginUserMessageId.set(task.originUserMessageId, task);
      attachMsgToTask(task.originUserMessageId, task);
    }
    return task;
  };

  // Track latest status per child session so an older completed round doesn't
  // mask a newer running round (or vice versa, only the latest round per child
  // represents that child's current state).
  const latestChildStatus = new Map<string, BotTaskStatus>();
  const taskChildren = new Map<string, Set<string>>();

  // Pass 1: discover tasks from all bot-worker / bot-delegation cards, and
  // associate each card + its originating user message + the assistant
  // dispatch messages immediately surrounding the card.
  let currentUserMsg: ChatMessage | null = null;
  let pendingAssistantIdsSinceUser: string[] = [];
  let dispatchTaskForCurrentUser: BotTaskThread | null = null;

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;

    if (m.role === "user") {
      currentUserMsg = m;
      pendingAssistantIdsSinceUser = [];
      dispatchTaskForCurrentUser = null;
      continue;
    }

    if (m.role === "system" && m.blocks.length === 1) {
      const b = m.blocks[0]!;
      if (b.kind === "context-divider") {
        currentUserMsg = null;
        pendingAssistantIdsSinceUser = [];
        dispatchTaskForCurrentUser = null;
        continue;
      }

      if (b.kind === "bot-worker" && !b.isInit) {
        const task = ensureTask({
          originUserMsg: currentUserMsg,
          explicitOriginId: b.originUserMessageId,
          explicitOriginSnippet: b.originPromptSnippet,
          childSessionId: b.workerSessionId,
          title: b.title,
          projectName: b.projectName,
          modelLabel: b.modelLabel,
          createdAt: b.startedAt,
        });
        if (!task.workerSessionIds.includes(b.workerSessionId)) {
          task.workerSessionIds.push(b.workerSessionId);
        }
        if (!task.cardMessageIds.includes(m.id)) {
          task.cardMessageIds.push(m.id);
        }
        byCardMessageId.set(m.id, task);
        byChildSessionId.set(b.workerSessionId, task);
        attachMsgToTask(m.id, task);

        const awaiting = Boolean(awaitingSessionIds?.has(b.workerSessionId));
        latestChildStatus.set(b.workerSessionId, mapCardStatus(b.status, awaiting));
        let children = taskChildren.get(task.id);
        if (!children) {
          children = new Set();
          taskChildren.set(task.id, children);
        }
        children.add(b.workerSessionId);

        // Attach the Bot's immediate dispatch narration messages (between the
        // user prompt and this card) to the same task thread.
        if (currentUserMsg && task.originUserMessageId === currentUserMsg.id) {
          for (const aid of pendingAssistantIdsSinceUser) {
            attachMsgToTask(aid, task);
          }
          dispatchTaskForCurrentUser = task;
        }
        continue;
      }

      if (b.kind === "bot-delegation") {
        const task = ensureTask({
          originUserMsg: currentUserMsg,
          explicitOriginId: b.originUserMessageId,
          explicitOriginSnippet: b.originPromptSnippet,
          childSessionId: b.delegationSessionId,
          title: b.title,
          projectName: `@${b.targetBotName}`,
          createdAt: b.startedAt,
        });
        if (!task.delegationSessionIds.includes(b.delegationSessionId)) {
          task.delegationSessionIds.push(b.delegationSessionId);
        }
        if (!task.cardMessageIds.includes(m.id)) {
          task.cardMessageIds.push(m.id);
        }
        byCardMessageId.set(m.id, task);
        byChildSessionId.set(b.delegationSessionId, task);
        attachMsgToTask(m.id, task);

        const awaiting = Boolean(awaitingSessionIds?.has(b.delegationSessionId));
        latestChildStatus.set(b.delegationSessionId, mapCardStatus(b.status, awaiting));
        let children = taskChildren.get(task.id);
        if (!children) {
          children = new Set();
          taskChildren.set(task.id, children);
        }
        children.add(b.delegationSessionId);

        if (currentUserMsg && task.originUserMessageId === currentUserMsg.id) {
          for (const aid of pendingAssistantIdsSinceUser) {
            attachMsgToTask(aid, task);
          }
          dispatchTaskForCurrentUser = task;
        }
        continue;
      }
    }

    if (m.role === "assistant") {
      // Check if this starts a wakeup report turn (`turnMeta.replyTo`).
      if (m.turnMeta?.replyTo && m.turnMeta.replyTo.length > 0) {
        // Clear pending dispatch tracking — this is a separate wakeup turn.
        pendingAssistantIdsSinceUser = [];
        dispatchTaskForCurrentUser = null;
        continue;
      }
      if (dispatchTaskForCurrentUser) {
        attachMsgToTask(m.id, dispatchTaskForCurrentUser);
      } else {
        pendingAssistantIdsSinceUser.push(m.id);
      }
    }
  }

  if (tasks.length === 0) return EMPTY_BOT_TASK_GRAPH;

  // Compute aggregated status per task from each child session's latest round.
  for (const task of tasks) {
    const children = taskChildren.get(task.id);
    let agg: BotTaskStatus | null = null;
    if (children) {
      for (const cid of children) {
        const st = latestChildStatus.get(cid);
        if (st) agg = mergeTaskStatus(agg, st);
      }
    }
    task.status = agg ?? "done";
  }

  const resolveQuoteTask = (quote: TurnReplyQuote): BotTaskThread | null => {
    const childId = quote.kind === "bot-delegation" ? quote.delegationSessionId : quote.workerSessionId;
    return (
      byCardMessageId.get(quote.cardMessageId) ??
      byChildSessionId.get(childId) ??
      (quote.originUserMessageId ? byOriginUserMessageId.get(quote.originUserMessageId) : undefined) ??
      null
    );
  };

  // Pass 2: associate every Bot wakeup report turn (`turnMeta.replyTo`) and all
  // assistant messages within that turn to the referenced task(s).
  let activeReportTasks: BotTaskThread[] = [];
  // Track the current report turn's opener slot per task so if the opener was
  // a pure-tool message folded into `panelBlocks`, the first displayable text
  // message in the same turn replaces the target anchor id (ensuring
  // `msgToRenderIndex` and `[data-message-id]` always resolve in DOM).
  let activeReportAnchorUpgraded = false;
  const hasVisibleDisplayBlock = (m: ChatMessage): boolean =>
    m.blocks.some((b) => b.kind === "text" && b.text.trim().length > 0);

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.role === "user") {
      activeReportTasks = [];
      activeReportAnchorUpgraded = false;
      continue;
    }
    if (m.role === "system") {
      // Context divider resets; inline cards inside a report turn don't clear
      // activeReportTasks unless it's a divider.
      if (m.blocks.length === 1 && m.blocks[0]?.kind === "context-divider") {
        activeReportTasks = [];
        activeReportAnchorUpgraded = false;
      }
      continue;
    }
    if (m.role === "assistant") {
      if (m.turnMeta) {
        const quotes = m.turnMeta.replyTo;
        if (quotes && quotes.length > 0) {
          const matched: BotTaskThread[] = [];
          for (const q of quotes) {
            const task = resolveQuoteTask(q);
            if (task && !matched.includes(task)) {
              matched.push(task);
            }
          }
          activeReportTasks = matched;
          activeReportAnchorUpgraded = hasVisibleDisplayBlock(m);
          for (const task of matched) {
            if (!task.reportMessageIds.includes(m.id)) {
              task.reportMessageIds.push(m.id);
              task.reportCount = task.reportMessageIds.length;
              task.latestReportMessageId = m.id;
            }
            attachMsgToTask(m.id, task);
          }
        } else {
          activeReportTasks = [];
          activeReportAnchorUpgraded = false;
        }
      } else if (activeReportTasks.length > 0) {
        const upgradeAnchor = !activeReportAnchorUpgraded && hasVisibleDisplayBlock(m);
        if (upgradeAnchor) activeReportAnchorUpgraded = true;
        for (const task of activeReportTasks) {
          if (upgradeAnchor && task.reportMessageIds.length > 0) {
            task.reportMessageIds[task.reportMessageIds.length - 1] = m.id;
            task.latestReportMessageId = m.id;
          }
          attachMsgToTask(m.id, task);
        }
      }
    }
  }

  // If a pending wakeup turn hasn't emitted its first assistant message yet,
  // ensure any quoted task is still resolvable (counts stay accurate once the
  // assistant opener lands).
  void runningTurnReplyTo;

  const primaryTaskForMessage = (msgId: string): BotTaskThread | null => {
    const ids = messageTaskIds.get(msgId);
    if (!ids || ids.length === 0) return null;
    return byId.get(ids[0]!) ?? null;
  };

  return {
    tasks,
    byId,
    byOriginUserMessageId,
    byCardMessageId,
    byChildSessionId,
    messageTaskIds,
    turnStartedAtTaskIds,
    primaryTaskForMessage,
    resolveQuoteTask,
  };
}
