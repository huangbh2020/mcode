/** BotManager stub for the antigravity-acp smoke: coordinator guard always passes. */
export const botManager = {
  guardCoordinatorToolCall: (
    _sessionId: string,
    _target: unknown,
  ): { blocked: boolean; reason?: string } => ({ blocked: false }),
};
