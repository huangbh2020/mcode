/**
 * esbuild-alias stub for `@main/lib/logger.js` — the real one requires the
 * electron package (CJS dynamic requires that blow up under plain Node).
 */
export const log = {
  info: (..._args: unknown[]) => {},
  warn: (..._args: unknown[]) => {},
  error: (..._args: unknown[]) => {},
};
