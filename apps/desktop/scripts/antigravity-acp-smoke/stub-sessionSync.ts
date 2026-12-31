/** sessionSync stub for the antigravity-acp smoke (no renderer broadcast). */
export function broadcastSessionChanged(_session: unknown): void {}
export function broadcastRuntimeEvent(_sessionId: string, _event: unknown): void {}
export function broadcastSessionDeleted(_sessionId: string): void {}
export function broadcastGitChanged(): void {}
export function toSlimSession(_s: unknown): unknown {
  return _s;
}
