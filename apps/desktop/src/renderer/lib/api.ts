/** Typed access to the API surface exposed to the renderer. Re-exported so
 *  components don't touch window.api directly (keeps the boundary explicit).
 *
 *  Two transports provide the same `Api` shape:
 *  - Electron (desktop): the preload bridge injects `window.api` (IPC).
 *  - Web (phone): no preload exists — `createWebApi()` builds the HTTP/SSE
 *    shim (whitelisted RPC + one SSE event stream) instead.
 *
 *  The switch lives HERE (module evaluation time) rather than in main.tsx,
 *  because every other module imports `api` at its own module top — an
 *  injection later in the boot sequence would race those imports. On the
 *  desktop the `??` short-circuits on the preload-provided object and the
 *  shim is never constructed.
 */
import type { Api } from "../../preload/index.js";
import { createWebApi } from "./webApi.js";

const remoteBootstrap = typeof window !== "undefined" ? window.mcodeRemote : undefined;

export const api: Api = remoteBootstrap
  ? createWebApi({
      baseUrl: remoteBootstrap.endpoint,
      token: remoteBootstrap.token,
      hostId: remoteBootstrap.hostId,
      hostName: remoteBootstrap.hostName,
    })
  : window.api ?? createWebApi();

/** True when the renderer runs inside an independent remote-host desktop window. */
export const isRemoteWindow: boolean = !!remoteBootstrap;

/** True when the renderer talks over HTTP/SSE rather than the local desktop IPC
 *  bridge (both phone browsers and independent remote-host windows). */
export const isWebTransport: boolean = !!remoteBootstrap || !window.api;

export type { StartSessionInput, SendTurnInput } from "@contracts/ipc";
