/** Smoke stub for the provider-scoped browser MCP host. The smoke exercises
 *  only the pure permission decisions around browser tools; the real host
 *  pulls in BrowserManager → better-sqlite3 → ws, unusable under plain Node. */
export async function collectOpenCodeBrowserMcp(): Promise<{ type: "remote"; url: string } | null> {
  return null;
}
export function bindOpenCodeBrowserTurn(): void {}
export async function disposeOpenCodeBrowserMcp(): Promise<void> {}
