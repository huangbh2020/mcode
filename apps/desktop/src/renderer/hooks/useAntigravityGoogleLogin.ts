/**
 * Shared React hook for driving in-app Antigravity (`agy acp --login`) Google
 * OAuth sign-in across both Settings (AntigravityAccountsPanel) and the chat
 * quick-add modal (AntigravityAccountDialog).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  AntigravityAccountPublic,
  AntigravityLoginState,
  AntigravityStartGoogleLoginInput,
} from "@contracts/ipc";
import { api } from "@renderer/lib/api.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";

const IDLE_STATE: AntigravityLoginState = { active: false, phase: "idle" };

export function useAntigravityGoogleLogin(opts?: {
  enabled?: boolean;
  sessionId?: string;
  onSucceeded?: (account: AntigravityAccountPublic) => void;
}) {
  const enabled = opts?.enabled ?? true;
  const sessionId = opts?.sessionId;
  const syncAntigravityAccountActivated = useSessionStore(
    (s) => s.syncAntigravityAccountActivated,
  );
  const [loginState, setLoginState] = useState<AntigravityLoginState>(IDLE_STATE);
  const [starting, setStarting] = useState(false);
  const onSucceededRef = useRef(opts?.onSucceeded);
  onSucceededRef.current = opts?.onSucceeded;
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const lastHandledSuccessIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let disposed = false;

    void api.antigravity
      .getGoogleLoginState()
      .then((s) => {
        if (!disposed) setLoginState(s);
      })
      .catch(() => {});

    const unsub = api.on.antigravityLoginEvent((msg) => {
      if (disposed) return;
      const next = msg.state;
      setLoginState(next);
      if (next.phase === "succeeded" && next.account) {
        const key = `${next.account.id}:${next.reauthAccountId ?? "new"}`;
        if (lastHandledSuccessIdRef.current !== key) {
          lastHandledSuccessIdRef.current = key;
          void syncAntigravityAccountActivated(next.account.id, {
            sessionId: sessionIdRef.current,
            reauthAccountId: next.reauthAccountId,
          }).then(() => {
            if (!disposed) onSucceededRef.current?.(next.account!);
          });
        }
      }
    });

    return () => {
      disposed = true;
      unsub();
    };
  }, [enabled, syncAntigravityAccountActivated]);

  const startLogin = useCallback(async (input?: AntigravityStartGoogleLoginInput) => {
    lastHandledSuccessIdRef.current = null;
    setStarting(true);
    try {
      const res = await api.antigravity.startGoogleLogin(input);
      if (!res.ok) {
        setLoginState({
          active: false,
          phase: "error",
          ...(input?.reauthAccountId ? { reauthAccountId: input.reauthAccountId } : {}),
          error: res.error ?? "Google 登录启动失败",
        });
      }
      return res;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setLoginState({
        active: false,
        phase: "error",
        ...(input?.reauthAccountId ? { reauthAccountId: input.reauthAccountId } : {}),
        error: message,
      });
      return { ok: false, error: message };
    } finally {
      setStarting(false);
    }
  }, []);

  const cancelLogin = useCallback(async () => {
    try {
      await api.antigravity.cancelGoogleLogin();
    } catch {
      // Main process emits the final cancelled/error state; ignore transport errors.
    }
  }, []);

  const submitCode = useCallback(async (codeOrUrl: string): Promise<{ ok: boolean; error?: string }> => {
    try {
      return await api.antigravity.submitGoogleLoginCode({ codeOrUrl });
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }, []);

  const resetLoginState = useCallback(() => {
    lastHandledSuccessIdRef.current = null;
    setLoginState(IDLE_STATE);
  }, []);

  return {
    loginState,
    starting,
    startLogin,
    submitCode,
    cancelLogin,
    resetLoginState,
  };
}
