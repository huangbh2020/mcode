/** chromeRelay stub for the browser-script smoke (esbuild alias target). */
export const chromeStub = {
  connected: false,
  commands: [] as Array<{ method: string; params: unknown; targetId?: string }>,
  handler: null as
    | ((method: string, params: unknown, targetId?: string) => { ok: true; result: unknown } | { ok: false; error: string })
    | null,
};

export const chromeRelayStatus = () => ({
  enabled: chromeStub.connected,
  listening: chromeStub.connected,
  port: chromeStub.connected ? 9222 : null,
  connected: chromeStub.connected,
  chromeVersion: chromeStub.connected ? "132.0.0.0" : null,
});

export const chromeRelayCommand = async (
  method: string,
  params?: unknown,
  opts?: { targetId?: string },
): Promise<{ ok: true; result: unknown } | { ok: false; error: string }> => {
  chromeStub.commands.push({ method, params, targetId: opts?.targetId });
  if (!chromeStub.connected) {
    return { ok: false, error: "stub: chrome relay not available in smoke" };
  }
  if (chromeStub.handler) {
    return chromeStub.handler(method, params, opts?.targetId);
  }
  return { ok: true, result: {} };
};
