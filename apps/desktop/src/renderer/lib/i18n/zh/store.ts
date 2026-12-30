/**
 * store area messages. Keys follow the area's prefix convention.
 * zh is the source of truth for `MessageId`.
 */
export const zh = {
  // ── event-ingest toasts (sessionStore.ingestEvent → pushToast) ──
  "store.toast.backgroundTaskDone": "后台任务完成",
  "store.toast.backgroundTaskDoneBody": "子代理任务已结束",
  "store.toast.agentQuestion": "Agent 有问题要问你",
  "store.toast.toolApprovalNeeded": "需要审批工具调用",
  "store.toast.planApprovalPending": "计划待审批",
  "store.toast.planApprovalPendingBody": "查看并批准执行计划",
  "store.toast.errorOccurred": "发生错误",
  "store.toast.turnComplete": "回合完成",
  "store.toast.turnCompleteBody": "Agent 已完成本轮任务",
  "store.toast.turnIncomplete": "任务提前中断",
  "store.toast.sessionDeleteProtected": "无法删除：该会话正被定时任务「{task}」使用",
  "store.toast.sessionDeleteProtectedBody": "请改为在定时任务面板中删除对应任务。",
  "store.toast.sessionDeleteFailed": "删除会话失败：{error}",
  "store.error.botCoordGuardBlocked": "协调者守卫拦截了工具调用且模型未返回正文：{detail}",
} as const;
