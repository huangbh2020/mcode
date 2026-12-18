/**
 * Plugin Platform v2 — Isolated `<webview>` host component (§5.2 + §5.6).
 *
 * Mounts `<webview src="mcode-plugin-frame://<pluginKey>/<entry>"
 * partition="persist:pluginapps-<pluginKey>">`, registers the guest
 * `webContentsId` with main's Host API router on `dom-ready`, and performs
 * cache-busting reloads when dev hot-reload bumps `pluginFrameReloadNonceByKey`.
 */
import { createElement, useEffect, useRef, useState } from "react";
import { api } from "@renderer/lib/api.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import {
  PLUGIN_APP_FRAME_SCHEME,
  PLUGIN_APP_PARTITION_PREFIX,
  type PluginAppPanelPlacement,
  type PluginAppSurface,
} from "@contracts/ipc";

interface ElectronWebviewElement extends HTMLElement {
  src: string;
  partition: string;
  getWebContentsId(): number;
  reload(): void;
  reloadIgnoringCache(): void;
}

export interface PluginPanelWebviewProps {
  pluginKey: string;
  entry: string;
  surface: PluginAppSurface;
  targetId: string;
  placement?: PluginAppPanelPlacement;
  editorSessionId?: string;
  /** Increment to force a manual reload of the guest frame. */
  manualReloadNonce?: number;
  className?: string;
}

export function PluginPanelWebview({
  pluginKey,
  entry,
  surface,
  targetId,
  placement,
  editorSessionId,
  manualReloadNonce = 0,
  className,
}: PluginPanelWebviewProps) {
  const webviewRef = useRef<ElectronWebviewElement | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const devReloadNonce = useSessionStore(
    (s) => s.pluginFrameReloadNonceByKey[pluginKey] ?? 0,
  );
  const prevDevNonce = useRef(devReloadNonce);
  const prevManualNonce = useRef(manualReloadNonce);

  const normalizedEntry = entry.replace(/\\/g, "/").replace(/^\/+/, "");
  const query = placement ? `?placement=${encodeURIComponent(placement)}` : "";
  const frameUrl = `${PLUGIN_APP_FRAME_SCHEME}://${encodeURIComponent(pluginKey)}/${normalizedEntry}${query}`;
  const partition = `${PLUGIN_APP_PARTITION_PREFIX}${pluginKey}`;

  useEffect(() => {
    const el = webviewRef.current;
    if (!el) return;

    const onDomReady = () => {
      setLoadError(null);
      try {
        const wcId = el.getWebContentsId();
        if (typeof wcId === "number" && wcId > 0) {
          void api.pluginApps.registerFrame({
            webContentsId: wcId,
            pluginKey,
            surface,
            targetId,
            placement,
            editorSessionId,
          });
        }
      } catch {
        // Guest may have been destroyed before dom-ready settled.
      }
    };

    const onDidFailLoad = (ev: Event) => {
      const failEv = ev as Event & { errorCode?: number; errorDescription?: string; isMainFrame?: boolean };
      if (failEv.isMainFrame === false || failEv.errorCode === -3) return;
      setLoadError(failEv.errorDescription || `Load failed (${failEv.errorCode ?? "unknown"})`);
    };

    el.addEventListener("dom-ready", onDomReady);
    el.addEventListener("did-fail-load", onDidFailLoad);
    return () => {
      el.removeEventListener("dom-ready", onDomReady);
      el.removeEventListener("did-fail-load", onDidFailLoad);
    };
  }, [pluginKey, surface, targetId, placement, editorSessionId]);

  useEffect(() => {
    if (prevDevNonce.current === devReloadNonce) return;
    prevDevNonce.current = devReloadNonce;
    try {
      webviewRef.current?.reloadIgnoringCache();
    } catch {
      // ignore if not attached yet
    }
  }, [devReloadNonce]);

  useEffect(() => {
    if (prevManualNonce.current === manualReloadNonce) return;
    prevManualNonce.current = manualReloadNonce;
    try {
      webviewRef.current?.reloadIgnoringCache();
    } catch {
      // ignore if not attached yet
    }
  }, [manualReloadNonce]);

  return (
    <div className={className ? `relative ${className}` : "relative h-full w-full"}>
      {createElement("webview", {
        ref: webviewRef,
        src: frameUrl,
        partition,
        style: { position: "absolute", inset: 0, width: "100%", height: "100%", border: "none" },
      })}
      {loadError && (
        <div className="absolute inset-0 flex items-center justify-center bg-surface/95 p-4 text-center text-xs text-danger">
          <span>{loadError}</span>
        </div>
      )}
    </div>
  );
}
