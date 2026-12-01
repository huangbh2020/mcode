/**
 * esbuild-alias stub for the `electron` package — the real module resolves
 * the Electron binary and fails under plain Node. Only `app.getPath` is used
 * by the modules the smoke pulls in (the voice model root), so a tiny
 * surrogate is enough.
 */
export const app = {
  getPath(_name: string): string {
    return "/fake/userData";
  },
};
export default { app };
