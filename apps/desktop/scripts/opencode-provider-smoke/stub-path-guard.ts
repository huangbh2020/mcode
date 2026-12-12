/** Smoke stub for @main/lib/pathGuard.js — imports electron's app otherwise.
 *  Provides minimal normalized-string implementations for smoke bundling. */
const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

export function samePath(a: string, b: string): boolean {
  return norm(a) === norm(b);
}

export function pathWithin(root: string, abs: string): boolean {
  const r = norm(root);
  const a = norm(abs);
  return a === r || a.startsWith(`${r}/`);
}

export function findContainingWorkspaceRoot(_absPath: string): string | null {
  return null;
}

export function isPasteTempPath(_abs: string): boolean {
  return false;
}
