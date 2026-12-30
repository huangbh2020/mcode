/** English mirror of `zh/store.ts`. */
export const en = {
  // ── event-ingest toasts (sessionStore.ingestEvent → pushToast) ──
  "store.toast.backgroundTaskDone": "Background task finished",
  "store.toast.backgroundTaskDoneBody": "A subagent task has finished",
  "store.toast.agentQuestion": "The agent has a question for you",
  "store.toast.toolApprovalNeeded": "Tool call needs approval",
  "store.toast.planApprovalPending": "Plan awaiting approval",
  "store.toast.planApprovalPendingBody": "Review and approve the plan",
  "store.toast.errorOccurred": "Error occurred",
  "store.toast.turnComplete": "Turn complete",
  "store.toast.turnCompleteBody": "The agent has finished this turn",
  "store.toast.turnIncomplete": "Task ended early",
  "store.toast.sessionDeleteProtected": "Cannot delete: bound to scheduled task \"{task}\"",
  "store.toast.sessionDeleteProtectedBody": "Delete the task from the Schedule panel instead.",
  "store.toast.sessionDeleteFailed": "Failed to delete session: {error}",
  "store.error.botCoordGuardBlocked": "Coordinator guard blocked a tool call and the model ended without a reply: {detail}",
} as const;
