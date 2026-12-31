/** sessionSync stub for the antigravity-acp smoke (records broadcasts). */
export const smokeBroadcasts = {
  sessions: [] as unknown[],
  bots: [] as string[],
  automations: [] as string[],
  reset(): void {
    this.sessions.length = 0;
    this.bots.length = 0;
    this.automations.length = 0;
  },
};

export function broadcastSessionChanged(session: unknown): void {
  smokeBroadcasts.sessions.push(session);
}
export function broadcastBotUpdated(botId: string): void {
  smokeBroadcasts.bots.push(botId);
}
export function broadcastAutomationChanged(automationId: string): void {
  smokeBroadcasts.automations.push(automationId);
}
export function broadcastRuntimeEvent(_sessionId: string, _event: unknown): void {}
export function broadcastSessionDeleted(_sessionId: string): void {}
export function broadcastGitChanged(): void {}
export function toSlimSession(_s: unknown): unknown {
  return _s;
}
