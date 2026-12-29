/**
 * Must be imported FIRST in `src/main/index.ts` (zero imports of its own) so
 * Rollup hoists it ahead of every bundled module's top-level code.
 *
 * libuv sizes its threadpool lazily on the very first `uv_work_submit` call;
 * setting `UV_THREADPOOL_SIZE` at the bottom of `index.ts` (after 49 imports)
 * placed it at the tail of the 2.5MB bundle, where it could execute after
 * top-level async I/O had already locked the pool at the default 4 threads.
 */
if (!process.env.UV_THREADPOOL_SIZE) {
  process.env.UV_THREADPOOL_SIZE = "16";
}
