/**
 * Unified pending-attention resolver for Bots and their dispatched Workers.
 *
 * Combines live session rows from both `useBotStore.sessionsByBot` and
 * `useSessionStore.orchWorkersById` (populated immediately on `session.changed`)
 * so every surface — left sidebar, Bots header, session tab, Bot contact
 * header, inline BotWorkerCard, BotDetailDialog, and in-Bot-chat approval
 * prompts — stays in exact lockstep whenever a Bot or any of its Workers is
 * blocked waiting for tool approval, plan approval, or AskUserQuestion.
 */
import type {
  ApprovalRequestEvent,
  AskUserQuestionItem,
  PlanApprovalRequestEvent,
} from "@contracts/runtime";
import type { Session } from "@contracts/session";

export type PendingQuestionMap = Record<
  string,
  { questions: AskUserQuestionItem[]; requestId?: string }
>;

export type PendingPlanMap = Record<string, PlanApprovalRequestEvent>;

export type BotPendingPromptItem =
  | {
      kind: "approval";
      sessionId: string;
      workerSession: Session | null;
      approval: ApprovalRequestEvent;
    }
  | {
      kind: "plan";
      sessionId: string;
      workerSession: Session | null;
      planApproval: PlanApprovalRequestEvent;
    }
  | {
      kind: "question";
      sessionId: string;
      workerSession: Session | null;
      questions: AskUserQuestionItem[];
    };

export type SessionPendingAttention =
  | { kind: "approval"; toolName: string; count: number }
  | { kind: "plan"; count: number }
  | { kind: "question"; count: number }
  | null;

export interface BotAttentionSummary {
  totalPending: number;
  ownPending: number;
  workerPending: number;
  runningWorkers: number;
  firstToolName?: string;
}

export interface SessionSubtreeActivity {
  hasPending: boolean;
  isRunning: boolean;
}

export const EMPTY_BOT_PENDING_PROMPTS: BotPendingPromptItem[] = [];

/** Fast O(1) check for whether ANY approval / plan / question prompt is
 *  currently pending anywhere in the app. 99%+ of renders have none, letting
 *  Bot cards and tab badges skip building session/descendant indexes entirely. */
export function hasAnyPendingAttention(
  pendingApprovals: ReadonlyArray<ApprovalRequestEvent>,
  pendingPlanApprovalBySession: PendingPlanMap,
  pendingQuestionBySession: PendingQuestionMap,
): boolean {
  if (pendingApprovals.length > 0) return true;
  for (const _ in pendingPlanApprovalBySession) return true;
  for (const _ in pendingQuestionBySession) return true;
  return false;
}

/** Build a unified id→Session index across `sessionsByBot` and `orchWorkersById`. */
function indexAllKnownSessions(
  sessionsByBot: Record<string, Session[]>,
  orchWorkersById: Record<string, Session>,
): Map<string, Session> {
  const all = new Map<string, Session>();
  for (const list of Object.values(sessionsByBot)) {
    for (const s of list) all.set(s.id, s);
  }
  for (const s of Object.values(orchWorkersById)) {
    all.set(s.id, s);
  }
  return all;
}

export interface BotSessionIndex {
  allSessions: Map<string, Session>;
  childrenByParent: Map<string, Session[]>;
  ownSessionsByBot: Map<string, Set<string>>;
  workersByBot: Map<string, Map<string, Session>>;
}

/** Build a single unified index across `sessionsByBot` and `orchWorkersById` so
 *  multi-bot views (e.g. sidebar) compute attention summaries in O(S+B). */
export function buildBotSessionIndex(
  sessionsByBot: Record<string, Session[]>,
  orchWorkersById: Record<string, Session>,
): BotSessionIndex {
  const allSessions = indexAllKnownSessions(sessionsByBot, orchWorkersById);
  const childrenByParent = new Map<string, Session[]>();
  const ownSessionsByBot = new Map<string, Set<string>>();
  const workersByBot = new Map<string, Map<string, Session>>();
  for (const s of allSessions.values()) {
    if (s.parentSessionId) {
      const arr = childrenByParent.get(s.parentSessionId);
      if (arr) arr.push(s);
      else childrenByParent.set(s.parentSessionId, [s]);
    }
    if (s.botId) {
      if (s.kind === "bot-worker") {
        let map = workersByBot.get(s.botId);
        if (!map) {
          map = new Map<string, Session>();
          workersByBot.set(s.botId, map);
        }
        map.set(s.id, s);
      } else if (s.kind === "bot") {
        let set = ownSessionsByBot.get(s.botId);
        if (!set) {
          set = new Set<string>();
          ownSessionsByBot.set(s.botId, set);
        }
        set.add(s.id);
      }
    }
  }
  return { allSessions, childrenByParent, ownSessionsByBot, workersByBot };
}

/** Walk `parentSessionId` links downward from `seedParentIds` using a
 *  pre-built adjacency map. */
function collectDescendantSessionsFromIndex(
  seedParentIds: Set<string>,
  childrenByParent: Map<string, Session[]>,
): Map<string, Session> {
  const descendants = new Map<string, Session>();
  const queue = Array.from(seedParentIds);
  const visited = new Set<string>(queue);
  while (queue.length > 0) {
    const pid = queue.shift()!;
    const kids = childrenByParent.get(pid);
    if (!kids) continue;
    for (const kid of kids) {
      if (visited.has(kid.id)) continue;
      visited.add(kid.id);
      descendants.set(kid.id, kid);
      queue.push(kid.id);
    }
  }
  return descendants;
}

/** Walk `parentSessionId` links downward from `seedParentIds` and return every
 *  descendant session (Workers, delegated peer-Bot sessions, and their nested
 *  Workers / sub-delegations). */
function collectDescendantSessions(
  seedParentIds: Set<string>,
  allSessions: Map<string, Session>,
): Map<string, Session> {
  const childrenByParent = new Map<string, Session[]>();
  for (const s of allSessions.values()) {
    if (!s.parentSessionId) continue;
    const arr = childrenByParent.get(s.parentSessionId);
    if (arr) arr.push(s);
    else childrenByParent.set(s.parentSessionId, [s]);
  }
  return collectDescendantSessionsFromIndex(seedParentIds, childrenByParent);
}

/** Merge all known subordinate sessions (`bot-worker` + delegated peer-Bot
 *  descendants) for `botId`, deduped by session id. */
export function collectBotWorkerSessions(
  botId: string,
  sessionsByBot: Record<string, Session[]>,
  orchWorkersById: Record<string, Session>,
): Map<string, Session> {
  const all = indexAllKnownSessions(sessionsByBot, orchWorkersById);
  const ownSessionIds = new Set<string>();
  const map = new Map<string, Session>();
  for (const s of all.values()) {
    if (s.botId !== botId) continue;
    if (s.kind === "bot-worker") {
      map.set(s.id, s);
    } else if (s.kind === "bot") {
      ownSessionIds.add(s.id);
    }
  }
  const descendants = collectDescendantSessions(ownSessionIds, all);
  for (const [id, s] of descendants.entries()) {
    if (!ownSessionIds.has(id)) {
      map.set(id, s);
    }
  }
  return map;
}

/** Collect all session ids directly owned by `botId` (home chat + any topic
 *  chats) alongside its subordinate worker and delegated-peer subtree sessions. */
export function collectBotSessionBuckets(
  botId: string,
  homeSessionId: string | null | undefined,
  sessionsByBot: Record<string, Session[]>,
  orchWorkersById: Record<string, Session>,
): { ownSessionIds: Set<string>; workerSessions: Map<string, Session> } {
  const all = indexAllKnownSessions(sessionsByBot, orchWorkersById);
  const ownSessionIds = new Set<string>();
  if (homeSessionId) ownSessionIds.add(homeSessionId);
  const workerSessions = new Map<string, Session>();

  for (const s of all.values()) {
    if (s.botId !== botId) continue;
    if (s.kind === "bot-worker") workerSessions.set(s.id, s);
    else if (s.kind === "bot") ownSessionIds.add(s.id);
  }
  const descendants = collectDescendantSessions(ownSessionIds, all);
  for (const [id, s] of descendants.entries()) {
    if (!ownSessionIds.has(id)) {
      workerSessions.set(id, s);
    }
  }
  return { ownSessionIds, workerSessions };
}

/** Inspect a session AND its descendant subtree (e.g., a delegated peer-Bot
 *  session plus any Workers or sub-delegations it spawned) for pending approval,
 *  plan confirmation, or AskUserQuestion. Returns the first blocked session id. */
export function getSessionSubtreePendingAttention(
  rootSessionId: string,
  sessionsByBot: Record<string, Session[]>,
  orchWorkersById: Record<string, Session>,
  pendingApprovals: ReadonlyArray<ApprovalRequestEvent>,
  pendingPlanApprovalBySession: PendingPlanMap,
  pendingQuestionBySession: PendingQuestionMap,
): { sessionId: string; attention: NonNullable<SessionPendingAttention> } | null {
  if (
    !hasAnyPendingAttention(
      pendingApprovals,
      pendingPlanApprovalBySession,
      pendingQuestionBySession,
    )
  ) {
    return null;
  }
  const direct = getSessionPendingAttention(
    rootSessionId,
    pendingApprovals,
    pendingPlanApprovalBySession,
    pendingQuestionBySession,
  );
  if (direct) return { sessionId: rootSessionId, attention: direct };

  const all = indexAllKnownSessions(sessionsByBot, orchWorkersById);
  const descendants = collectDescendantSessions(new Set([rootSessionId]), all);
  for (const sid of descendants.keys()) {
    const att = getSessionPendingAttention(
      sid,
      pendingApprovals,
      pendingPlanApprovalBySession,
      pendingQuestionBySession,
    );
    if (att) return { sessionId: sid, attention: att };
  }
  return null;
}

/** Inspect whether one specific session (e.g. a Worker card or row) is blocked
 *  waiting on tool approval, plan approval, or AskUserQuestion. */
export function getSessionPendingAttention(
  sessionId: string,
  pendingApprovals: ReadonlyArray<ApprovalRequestEvent>,
  pendingPlanApprovalBySession: PendingPlanMap,
  pendingQuestionBySession: PendingQuestionMap,
): SessionPendingAttention {
  let approvalCount = 0;
  let firstToolName = "";
  for (const ap of pendingApprovals) {
    if (ap.sessionId === sessionId) {
      if (approvalCount === 0) firstToolName = ap.toolName;
      approvalCount += 1;
    }
  }
  if (approvalCount > 0) {
    return { kind: "approval", toolName: firstToolName, count: approvalCount };
  }
  if (pendingPlanApprovalBySession[sessionId]) {
    return { kind: "plan", count: 1 };
  }
  if (pendingQuestionBySession[sessionId]) {
    return { kind: "question", count: 1 };
  }
  return null;
}

/** Inspect a session AND all of its descendant sessions (Workers, delegated
 *  peer-Bot sessions, and their nested Workers / sub-delegations) using a
 *  pre-built `BotSessionIndex`. Returns whether any session in the subtree is
 *  currently blocked on approval/plan/question or actively running. */
export function getSessionSubtreeActivityFromIndex(
  rootSessionId: string,
  index: BotSessionIndex,
  runningBySession: Record<string, boolean>,
  pendingApprovals: ReadonlyArray<ApprovalRequestEvent>,
  pendingPlanApprovalBySession: PendingPlanMap,
  pendingQuestionBySession: PendingQuestionMap,
): SessionSubtreeActivity {
  const anyPending = hasAnyPendingAttention(
    pendingApprovals,
    pendingPlanApprovalBySession,
    pendingQuestionBySession,
  );
  const checkPending = (sid: string): boolean =>
    anyPending &&
    Boolean(
      getSessionPendingAttention(
        sid,
        pendingApprovals,
        pendingPlanApprovalBySession,
        pendingQuestionBySession,
      ),
    );

  let hasPending = checkPending(rootSessionId);
  let isRunning = hasPending || Boolean(runningBySession[rootSessionId]);

  if (!hasPending || !isRunning) {
    const descendants = collectDescendantSessionsFromIndex(
      new Set([rootSessionId]),
      index.childrenByParent,
    );
    for (const sid of descendants.keys()) {
      if (!hasPending && checkPending(sid)) {
        hasPending = true;
        isRunning = true;
        break;
      }
      if (!isRunning && runningBySession[sid]) {
        isRunning = true;
      }
    }
  }

  return { hasPending, isRunning };
}

/** Ordered queue of pending interactive prompts belonging to `botId`'s
 *  Workers (tool approvals → plan approvals → questions), rendered directly
 *  inside the parent Bot chat so users can approve without leaving the chat. */
export function getWorkerPendingPromptsForBot(
  botId: string,
  sessionsByBot: Record<string, Session[]>,
  orchWorkersById: Record<string, Session>,
  pendingApprovals: ReadonlyArray<ApprovalRequestEvent>,
  pendingPlanApprovalBySession: PendingPlanMap,
  pendingQuestionBySession: PendingQuestionMap,
): BotPendingPromptItem[] {
  if (
    !hasAnyPendingAttention(
      pendingApprovals,
      pendingPlanApprovalBySession,
      pendingQuestionBySession,
    )
  ) {
    return EMPTY_BOT_PENDING_PROMPTS;
  }
  const workers = collectBotWorkerSessions(botId, sessionsByBot, orchWorkersById);
  if (workers.size === 0) return EMPTY_BOT_PENDING_PROMPTS;

  const items: BotPendingPromptItem[] = [];
  for (const ap of pendingApprovals) {
    const workerSession = workers.get(ap.sessionId);
    if (workerSession) {
      items.push({ kind: "approval", sessionId: ap.sessionId, workerSession, approval: ap });
    }
  }
  for (const [sid, planApproval] of Object.entries(pendingPlanApprovalBySession)) {
    const workerSession = workers.get(sid);
    if (workerSession) {
      items.push({ kind: "plan", sessionId: sid, workerSession, planApproval });
    }
  }
  for (const [sid, q] of Object.entries(pendingQuestionBySession)) {
    const workerSession = workers.get(sid);
    if (workerSession) {
      items.push({ kind: "question", sessionId: sid, workerSession, questions: q.questions });
    }
  }
  return items;
}

/** Aggregate live pending approvals/plans/questions and running workers for a
 *  Bot contact using a pre-built `BotSessionIndex`. */
export function getBotAttentionSummaryFromIndex(
  botId: string,
  homeSessionId: string | null | undefined,
  index: BotSessionIndex,
  runningBySession: Record<string, boolean>,
  pendingApprovals: ReadonlyArray<ApprovalRequestEvent>,
  pendingPlanApprovalBySession: PendingPlanMap,
  pendingQuestionBySession: PendingQuestionMap,
): BotAttentionSummary {
  const ownSessionIds = new Set<string>(index.ownSessionsByBot.get(botId));
  if (homeSessionId) ownSessionIds.add(homeSessionId);
  const workerSessions = new Map<string, Session>(index.workersByBot.get(botId));

  const descendants = collectDescendantSessionsFromIndex(ownSessionIds, index.childrenByParent);
  for (const [id, s] of descendants.entries()) {
    if (!ownSessionIds.has(id)) {
      workerSessions.set(id, s);
    }
  }

  let ownPending = 0;
  let workerPending = 0;
  let firstToolName: string | undefined;

  for (const ap of pendingApprovals) {
    if (ownSessionIds.has(ap.sessionId)) {
      ownPending += 1;
      if (!firstToolName) firstToolName = ap.toolName;
    } else if (workerSessions.has(ap.sessionId)) {
      workerPending += 1;
      if (!firstToolName) firstToolName = ap.toolName;
    }
  }
  for (const sid of Object.keys(pendingPlanApprovalBySession)) {
    if (ownSessionIds.has(sid)) ownPending += 1;
    else if (workerSessions.has(sid)) workerPending += 1;
  }
  for (const sid of Object.keys(pendingQuestionBySession)) {
    if (ownSessionIds.has(sid)) ownPending += 1;
    else if (workerSessions.has(sid)) workerPending += 1;
  }

  let runningWorkers = 0;
  for (const sid of workerSessions.keys()) {
    if (runningBySession[sid]) runningWorkers += 1;
  }

  return {
    totalPending: ownPending + workerPending,
    ownPending,
    workerPending,
    runningWorkers,
    firstToolName,
  };
}

/** Aggregate live pending approvals/plans/questions and running workers for a
 *  Bot contact (both its own sessions and all of its Workers). */
export function getBotAttentionSummary(
  botId: string,
  homeSessionId: string | null | undefined,
  sessionsByBot: Record<string, Session[]>,
  orchWorkersById: Record<string, Session>,
  runningBySession: Record<string, boolean>,
  pendingApprovals: ReadonlyArray<ApprovalRequestEvent>,
  pendingPlanApprovalBySession: PendingPlanMap,
  pendingQuestionBySession: PendingQuestionMap,
): BotAttentionSummary {
  const index = buildBotSessionIndex(sessionsByBot, orchWorkersById);
  return getBotAttentionSummaryFromIndex(
    botId,
    homeSessionId,
    index,
    runningBySession,
    pendingApprovals,
    pendingPlanApprovalBySession,
    pendingQuestionBySession,
  );
}
