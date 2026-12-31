/** db.ts stub for the antigravity-acp smoke (better-sqlite3 stays out of the bundle). */
export async function initDb(): Promise<void> {}
export async function awaitDb(): Promise<void> {}
export function getDb(): unknown {
  throw new Error("antigravity-acp-smoke: db stub");
}
export async function closeDb(): Promise<void> {}
