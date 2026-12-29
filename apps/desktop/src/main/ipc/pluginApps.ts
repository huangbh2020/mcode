/**
 * IPC handlers + main-process lifecycle glue for Plugin Platform v2
 * (docs/plugin-platform-v2-plan.md).
 *
 * Wires:
 *  - `pluginApps:*` renderer→main RPCs (list, data contributions, install,
 *    approve, setEnabled, remove, dev folders, settings, frame registration,
 *    custom editor document sessions, trusted-worker control)
 *  - `pluginHost:call` & `pluginHost:log` guest-webview→main Host API bridge
 *  - `domainGate`-style first-time confirmation dialog for `shell.openExternal`
 *  - `pluginApps:event` push channel (main→renderer)
 */
import {
  app,
  dialog,
  ipcMain,
  shell,
  utilityProcess,
  webContents,
  type IpcMain,
} from "electron";
import { join } from "node:path";
import {
  IPC,
  PluginAppsApproveSchema,
  PluginAppsCatalogInstallSchema,
  PluginAppsCatalogListSchema,
  PluginAppsCheckUpdatesSchema,
  PluginAppsDevAddSchema,
  PluginAppsDevRemoveSchema,
  PluginAppsDiscoverInProjectSchema,
  PluginAppsEditorCloseSchema,
  PluginAppsEditorFlushSchema,
  PluginAppsEditorOpenSchema,
  PluginAppsEditorReloadSchema,
  PluginAppsEditorSaveSchema,
  PluginAppsGetSettingsSchema,
  PluginAppsInstallGitSchema,
  PluginAppsInstallLocalSchema,
  PluginAppsInstallMarketplaceSchema,
  PluginAppsRegisterFrameSchema,
  PluginAppsRemoveSchema,
  PluginAppsResolveMentionSchema,
  PluginAppsResyncSchema,
  PluginAppsSearchMentionSchema,
  PluginAppsSetEnabledSchema,
  PluginAppsSetSettingsSchema,
  PluginAppsUpdateSchema,
  PluginAppsWorkerActionSchema,
  UI_LOCALE_SETTING_KEY,
  UI_TITLE_GEN_MODEL_SETTING_KEY,
  type PluginAppPushEvent,
} from "@contracts/ipc";
import { getMainWindow, sendToRenderer } from "@main/window.js";
import { ProjectRepo, SessionRepo, SettingRepo } from "@main/store/repositories.js";
import { runtimeManager } from "@main/claude/RuntimeManager.js";
import { TerminalManager } from "@main/terminal/TerminalManager.js";
import { getEffectiveTheme } from "@main/lib/theme.js";
import { hostOfUrl, isBrowserDomainTrusted, grantBrowserDomain } from "@main/browser/domainGate.js";
import { log } from "@main/lib/logger.js";
import { resolveModelForGitOp } from "@main/ipc/git.js";
import { buildCustomEnv, resolveActiveModel } from "@main/providers/claude-sdk/customEnv.js";
import { runClaudeOneShot } from "@main/providers/claude-sdk/claudeOneShot.js";
import {
  approvePluginApp,
  getAllDataContributions,
  getResolvedPluginApp,
  listPluginApps,
  readDevFolderRecords,
  readPluginSettingsValues,
  removeInstalledPluginApp,
  setPluginAppHostVersion,
  setPluginAppEnabled,
  writePluginSettingsValues,
} from "@main/pluginApp/store.js";
import {
  installPluginAppFromGit,
  installPluginAppFromLocal,
  installPluginAppFromMarketplace,
} from "@main/pluginApp/install.js";
import {
  installPluginAppFromCatalog,
  listDefaultPluginCatalog,
} from "@main/pluginApp/catalog.js";
import {
  addDevFolder,
  discoverPluginAppsInProject,
  removeDevFolder,
  setDevFolderEventSink,
  setDevFolderWorkerStopper,
  startAllDevWatchers,
  stopAllDevWatchers,
} from "@main/pluginApp/devFolders.js";
import {
  checkPluginAppUpdates,
  resyncPluginAppFromSource,
  updateInstalledPluginApp,
} from "@main/pluginApp/updates.js";
import { setFrameProtocolHooks } from "@main/pluginApp/frameProtocol.js";
import { shutdownTranspilerPool } from "@main/pluginApp/transpiler.js";
import {
  bindEditorSessionGuest,
  closePluginEditorSession,
  flushPluginEditorSession,
  openPluginEditorSession,
  reloadPluginEditorSession,
  savePluginEditorSession,
  setEditorSessionPushFn,
} from "@main/pluginApp/editorSessions.js";
import {
  broadcastPluginHostEvent,
  getBoundPluginFrame,
  registerBoundPluginFrame,
  sendEventToFrame,
  unregisterBoundPluginFrame,
} from "@main/pluginApp/hostApi/events.js";
import { dispatchHostApiCall, type HostApiDeps } from "@main/pluginApp/hostApi/methods.js";
import { listWebhookChannels } from "@main/notifications/webhooks/store.js";
import { dispatchPluginWebhook } from "@main/notifications/webhooks/registry.js";
import {
  configurePluginWorkerManager,
  createElectronUtilityProcessSpawner,
  ensurePluginWorkerStarted,
  resolvePluginMention,
  searchPluginMention,
  stopAllPluginWorkers,
  stopPluginWorker,
  withPluginWorkerStopped,
} from "@main/pluginApp/workerManager.js";
import {
  listPluginMentionDescriptors,
  shutdownPluginToolsMcp,
} from "@main/pluginApp/aiBridge.js";

function pushPluginAppEvent(event: PluginAppPushEvent): void {
  sendToRenderer(IPC.PLUGIN_APPS_EVENT, {
    channel: IPC.PLUGIN_APPS_EVENT,
    event,
  });
}

function buildHostApiDeps(): HostApiDeps {
  return {
    appVersion: app.getVersion(),
    getLocale: () => {
      try {
        return SettingRepo.get(UI_LOCALE_SETTING_KEY) === "en" ? "en" : "zh";
      } catch {
        return "zh";
      }
    },
    getColorScheme: () => getEffectiveTheme(),
    listProjects: () => {
      try {
        return ProjectRepo.list().map((p) => ({
          id: p.id,
          name: p.name,
          path: p.path,
        }));
      } catch {
        return [];
      }
    },
    listSessions: () => {
      try {
        const running = new Set(runtimeManager.runningSessionIds());
        const out: Array<{
          id: string;
          projectId: string;
          title: string;
          providerId: string;
          status: "idle" | "running";
        }> = [];
        for (const p of ProjectRepo.list()) {
          for (const s of SessionRepo.listByProjectSlim(p.id)) {
            out.push({
              id: s.id,
              projectId: s.projectId,
              title: s.title,
              providerId: s.providerId ?? "claude-sdk",
              status: running.has(s.id) ? "running" : "idle",
            });
          }
        }
        return out;
      } catch {
        return [];
      }
    },
    sendTerminalText: (terminalId, text) => TerminalManager.write(terminalId, text),
    openExternalUrl: async (url, pluginKey) => {
      const host = hostOfUrl(url);
      if (!host) return { ok: false, error: "Invalid external URL" };

      if (!isBrowserDomainTrusted("__pluginApps__", host)) {
        const win = getMainWindow();
        const opts: Electron.MessageBoxOptions = {
          type: "question",
          title: "Open External Link",
          message: `Plugin "${pluginKey}" wants to open an external link`,
          detail: `${url}\n\nDomain: ${host}`,
          buttons: ["Open Once", "Always Trust Domain", "Cancel"],
          defaultId: 0,
          cancelId: 2,
          noLink: true,
        };
        const { response } = win
          ? await dialog.showMessageBox(win, opts)
          : await dialog.showMessageBox(opts);
        if (response === 2) {
          return { ok: false, error: "User cancelled external link" };
        }
        if (response === 1) {
          grantBrowserDomain("__pluginApps__", host, "global");
        }
      }

      await shell.openExternal(url);
      return { ok: true };
    },
    aiComplete: async ({ pluginKey, system, prompt, maxTokens, purpose }) => {
      // Pick the lightweight model configured for title gen when present,
      // otherwise fall back to the most recently updated session's custom model.
      let customModelId: string | undefined;
      let customModelRole: string | undefined;
      const storedTitleModel = SettingRepo.get(UI_TITLE_GEN_MODEL_SETTING_KEY);
      if (storedTitleModel) {
        const idx = storedTitleModel.indexOf(":");
        if (idx > 0) {
          customModelId = storedTitleModel.slice(0, idx);
          customModelRole = storedTitleModel.slice(idx + 1);
        } else {
          customModelId = storedTitleModel;
        }
      }
      if (!customModelId) {
        try {
          for (const p of ProjectRepo.list()) {
            const sessions = SessionRepo.listByProjectSlim(p.id);
            const match = sessions.find((s) => Boolean(s.customModelId));
            if (match?.customModelId) {
              customModelId = match.customModelId;
              break;
            }
          }
        } catch {
          // ignore
        }
      }

      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 30_000);
      let releaseBridge: (() => void) | undefined;
      try {
        let model: string | undefined;
        let env: ReturnType<typeof buildCustomEnv> | undefined;
        if (customModelId) {
          const resolved = await resolveModelForGitOp(customModelId, customModelRole);
          if (!resolved.ok) {
            return { ok: false, error: resolved.error };
          }
          releaseBridge = resolved.releaseBridge;
          model = resolveActiveModel(resolved.config);
          env = buildCustomEnv(resolved.config);
        }
        const effectiveSystem = [
          system?.trim(),
          `You are performing a single-turn completion (max ${maxTokens} tokens${purpose ? `, purpose: ${purpose}` : ""}) for Mcode plugin "${pluginKey}". Return only the requested output without extra chatter.`,
        ]
          .filter(Boolean)
          .join("\n\n");
        const { lastText, text } = await runClaudeOneShot({
          prompt,
          systemPrompt: effectiveSystem,
          model,
          env,
          tools: [],
          abortController: ac,
        });
        return {
          ok: true,
          text: (lastText || text).trim(),
          model: model ?? "default",
        };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      } finally {
        clearTimeout(timer);
        releaseBridge?.();
      }
    },
    listWebhookChannels: () =>
      listWebhookChannels()
        .filter((c) => c.enabled)
        .map((c) => ({ id: c.id, name: c.name, kind: c.kind })),
    sendWebhook: async ({ pluginKey, pluginName, channelIds, title, markdown }) => {
      const res = await dispatchPluginWebhook({
        pluginKey,
        pluginName,
        channelIds,
        title,
        markdown,
      });
      return {
        sent: res.sent,
        failed: res.failed,
        results: res.results.map((r) => ({
          channelId: r.channelId,
          channelName: r.channelName,
          ok: r.ok,
          ...(r.error ? { error: r.error } : {}),
        })),
      };
    },
  };
}

let runtimeInitialized = false;

/** Start dev watchers + wire worker manager / frame hooks after DB ready. */
export function initPluginAppsRuntime(): void {
  if (runtimeInitialized) return;
  runtimeInitialized = true;

  setPluginAppHostVersion(app.getVersion());
  setDevFolderEventSink(pushPluginAppEvent);
  // Dev-folder edits to a trusted-worker plugin must tear the running worker
  // down; it respawns lazily from the new sources on the next call.
  setDevFolderWorkerStopper((pluginKey) => stopPluginWorker(pluginKey));
  setFrameProtocolHooks({
    onPushEvent: pushPluginAppEvent,
    onFrameDestroyed: (wcId) => unregisterBoundPluginFrame(wcId),
  });
  setEditorSessionPushFn((wcId, event, payload) => sendEventToFrame(wcId, event, payload));

  // electron-vite emits main entries as `.js` (package.json has `"type": "module"`).
  const runnerPath = join(__dirname, "pluginWorkerRunner.js");
  const deps = buildHostApiDeps();
  configurePluginWorkerManager({
    runnerPath,
    spawner: createElectronUtilityProcessSpawner(utilityProcess),
    onPushEvent: pushPluginAppEvent,
    onPanelEvent: (pluginKey, event, payload) => {
      broadcastPluginHostEvent("worker.event", { event, payload }, { pluginKey });
    },
    onHostCall: async (pluginKey, method, params) => {
      return await dispatchHostApiCall(
        { pluginKey, surface: "worker", targetId: "main" },
        method,
        params,
        deps,
      );
    },
  });

  startAllDevWatchers();

  // Forward session status transitions to subscribed plugin frames (§6.3).
  // Deduplicate per sessionId so streaming text/thinking/tool deltas only emit
  // once on idle -> running and once on running -> idle.
  const lastBroadcastStatus = new Map<string, "running" | "idle">();
  runtimeManager.addObserver((ev) => {
    if (ev.type === "turn.done" || ev.type === "turn.incomplete" || ev.type === "error") {
      if (lastBroadcastStatus.get(ev.sessionId) === "idle") return;
      lastBroadcastStatus.set(ev.sessionId, "idle");
      if (lastBroadcastStatus.size > 500) {
        for (const [sid, st] of lastBroadcastStatus) {
          if (st === "idle") lastBroadcastStatus.delete(sid);
          if (lastBroadcastStatus.size <= 250) break;
        }
      }
      broadcastPluginHostEvent("session.status.changed", {
        sessionId: ev.sessionId,
        status: "idle",
      });
    } else if (ev.type === "text.delta" || ev.type === "thinking" || ev.type === "tool.use") {
      if (lastBroadcastStatus.get(ev.sessionId) === "running") return;
      lastBroadcastStatus.set(ev.sessionId, "running");
      broadcastPluginHostEvent("session.status.changed", {
        sessionId: ev.sessionId,
        status: "running",
      });
    }
  });
}

export function disposePluginAppsRuntime(): void {
  stopAllDevWatchers();
  shutdownTranspilerPool();
  void shutdownPluginToolsMcp().catch(() => {});
  void stopAllPluginWorkers();
}

export function registerPluginAppsHandlers(ipc: IpcMain): void {
  const deps = buildHostApiDeps();

  ipc.handle(IPC.PLUGIN_APPS_LIST, async () => {
    return {
      plugins: listPluginApps(),
      devFolders: readDevFolderRecords().map((d) => d.path),
    };
  });

  ipc.handle(IPC.PLUGIN_APPS_GET_DATA_CONTRIBUTIONS, async () => {
    return getAllDataContributions();
  });

  ipc.handle(IPC.PLUGIN_APPS_INSTALL_LOCAL, async (_evt, raw) => {
    const input = PluginAppsInstallLocalSchema.parse(raw);
    const res = await installPluginAppFromLocal(input.localPath, {
      appVersion: app.getVersion(),
    });
    if (res.ok) pushPluginAppEvent({ kind: "changed" });
    return res;
  });

  ipc.handle(IPC.PLUGIN_APPS_INSTALL_GIT, async (_evt, raw) => {
    const input = PluginAppsInstallGitSchema.parse(raw);
    const res = await installPluginAppFromGit(input.url, input.ref, {
      appVersion: app.getVersion(),
    });
    if (res.ok) pushPluginAppEvent({ kind: "changed" });
    return res;
  });

  ipc.handle(IPC.PLUGIN_APPS_INSTALL_MARKETPLACE, async (_evt, raw) => {
    const input = PluginAppsInstallMarketplaceSchema.parse(raw);
    const res = await installPluginAppFromMarketplace(input.marketplace, input.name, {
      appVersion: app.getVersion(),
    });
    if (res.ok) pushPluginAppEvent({ kind: "changed" });
    return res;
  });

  ipc.handle(IPC.PLUGIN_APPS_APPROVE, async (_evt, raw) => {
    const input = PluginAppsApproveSchema.parse(raw);
    const res = approvePluginApp(input.key, input.fingerprint, input.enable ?? true);
    if (res.ok) {
      // (Re-)approval is the gate after a manifest/code change: a worker that
      // was started from the previous code must not keep serving it. It comes
      // back lazily (and freshly loaded) on the next RPC / tool call.
      await stopPluginWorker(input.key);
      pushPluginAppEvent({ kind: "changed" });
    }
    return res;
  });

  ipc.handle(IPC.PLUGIN_APPS_SET_ENABLED, async (_evt, raw) => {
    const input = PluginAppsSetEnabledSchema.parse(raw);
    const res = setPluginAppEnabled(input.key, input.enabled);
    if (res.ok) {
      if (!input.enabled) {
        await stopPluginWorker(input.key);
      }
      pushPluginAppEvent({ kind: "changed" });
    }
    return res;
  });

  ipc.handle(IPC.PLUGIN_APPS_REMOVE, async (_evt, raw) => {
    const input = PluginAppsRemoveSchema.parse(raw);
    const res = await withPluginWorkerStopped(input.key, () =>
      removeInstalledPluginApp(input.key),
    );
    if (res.ok) pushPluginAppEvent({ kind: "changed" });
    return res;
  });

  ipc.handle(IPC.PLUGIN_APPS_DEV_ADD, async (_evt, raw) => {
    const input = PluginAppsDevAddSchema.parse(raw);
    return addDevFolder(input.folderPath);
  });

  ipc.handle(IPC.PLUGIN_APPS_DEV_REMOVE, async (_evt, raw) => {
    const input = PluginAppsDevRemoveSchema.parse(raw);
    const devs = readDevFolderRecords();
    const target = devs.find((d) => d.path === input.folderPath);
    if (target?.key) {
      await stopPluginWorker(target.key);
    }
    return removeDevFolder(input.folderPath);
  });

  ipc.handle(IPC.PLUGIN_APPS_DISCOVER_IN_PROJECT, async (_evt, raw) => {
    const input = PluginAppsDiscoverInProjectSchema.parse(raw);
    return { candidates: discoverPluginAppsInProject(input.projectPath) };
  });

  ipc.handle(IPC.PLUGIN_APPS_CATALOG_LIST, async (_evt, raw) => {
    const input = PluginAppsCatalogListSchema.parse(raw ?? {});
    return await listDefaultPluginCatalog({
      refresh: input.refresh,
      appVersion: app.getVersion(),
    });
  });

  ipc.handle(IPC.PLUGIN_APPS_CATALOG_INSTALL, async (_evt, raw) => {
    const input = PluginAppsCatalogInstallSchema.parse(raw);
    const res = await installPluginAppFromCatalog(input.subpath, {
      appVersion: app.getVersion(),
    });
    if (res.ok) pushPluginAppEvent({ kind: "changed" });
    return res;
  });

  ipc.handle(IPC.PLUGIN_APPS_RESYNC, async (_evt, raw) => {
    const input = PluginAppsResyncSchema.parse(raw);
    // Hold the worker stopped for the swap window so no RPC lands on a
    // half-replaced install directory (mirrors REMOVE).
    const res = await withPluginWorkerStopped(input.key, () =>
      resyncPluginAppFromSource(input.key, { appVersion: app.getVersion() }),
    );
    if (res.ok) {
      pushPluginAppEvent({ kind: "changed" });
      // Open `<webview>` panels reload from the freshly synced copy; a
      // trusted-worker respawns lazily from the new sources on next use.
      pushPluginAppEvent({ kind: "reloadFrame", pluginKey: res.plugin?.key ?? input.key });
    }
    return res;
  });

  ipc.handle(IPC.PLUGIN_APPS_UPDATE, async (_evt, raw) => {
    const input = PluginAppsUpdateSchema.parse(raw);
    const res = await withPluginWorkerStopped(input.key, () =>
      updateInstalledPluginApp(input.key, { appVersion: app.getVersion() }),
    );
    if (res.ok) {
      pushPluginAppEvent({ kind: "changed" });
      pushPluginAppEvent({ kind: "reloadFrame", pluginKey: res.plugin?.key ?? input.key });
    }
    return res;
  });

  ipc.handle(IPC.PLUGIN_APPS_CHECK_UPDATES, async (_evt, raw) => {
    const input = PluginAppsCheckUpdatesSchema.parse(raw ?? {});
    return await checkPluginAppUpdates({ force: input.force, appVersion: app.getVersion() });
  });

  ipc.handle(IPC.PLUGIN_APPS_GET_SETTINGS, async (_evt, raw) => {
    const input = PluginAppsGetSettingsSchema.parse(raw);
    const resolved = getResolvedPluginApp(input.key);
    if (!resolved || !resolved.manifest) {
      return { ok: false, values: {}, error: `Plugin "${input.key}" not found` };
    }
    return {
      ok: true,
      values: readPluginSettingsValues(input.key, resolved.manifest.settings ?? []),
    };
  });

  ipc.handle(IPC.PLUGIN_APPS_SET_SETTINGS, async (_evt, raw) => {
    const input = PluginAppsSetSettingsSchema.parse(raw);
    const resolved = getResolvedPluginApp(input.key);
    if (!resolved || !resolved.manifest) {
      return { ok: false, error: `Plugin "${input.key}" not found` };
    }
    const res = writePluginSettingsValues(
      input.key,
      resolved.manifest.settings ?? [],
      input.values,
    );
    return res.ok ? { ok: true } : { ok: false, error: res.error };
  });

  ipc.handle(IPC.PLUGIN_APPS_REGISTER_FRAME, async (_evt, raw) => {
    const input = PluginAppsRegisterFrameSchema.parse(raw);
    const wc = webContents.fromId(input.webContentsId);
    if (!wc || wc.isDestroyed()) {
      return { ok: false, error: "Guest webContents not found" };
    }
    // Verify the guest URL origin actually matches the claimed pluginKey
    try {
      const u = new URL(wc.getURL());
      const actualKey = decodeURIComponent(u.hostname);
      if (u.protocol !== "mcode-plugin-frame:" || actualKey !== input.pluginKey) {
        return { ok: false, error: "Guest webContents origin mismatch" };
      }
    } catch {
      return { ok: false, error: "Invalid guest URL" };
    }

    registerBoundPluginFrame({
      webContentsId: wc.id,
      pluginKey: input.pluginKey,
      surface: input.surface,
      targetId: input.targetId,
      placement: input.placement,
      editorSessionId: input.editorSessionId,
      sender: wc,
    });
    if (input.editorSessionId) {
      bindEditorSessionGuest(input.editorSessionId, wc.id);
    }
    // Initial snapshot push on frame attach (§6.3: subscribe gets initial state, then edge pushes)
    sendEventToFrame(wc.id, "theme.changed", { colorScheme: getEffectiveTheme() });
    const resolved = getResolvedPluginApp(input.pluginKey);
    if (resolved?.info.capabilities.includes("workspace:read")) {
      sendEventToFrame(wc.id, "project.changed", { projects: deps.listProjects() });
    }
    return { ok: true };
  });

  /* ── Phase 2.5 Custom Editor IPCs ── */

  ipc.handle(IPC.PLUGIN_APPS_EDITOR_OPEN, async (_evt, raw) => {
    const input = PluginAppsEditorOpenSchema.parse(raw);
    return openPluginEditorSession({
      pluginKey: input.pluginKey,
      editorId: input.editorId,
      filePath: input.filePath,
      readOnly: input.readOnly,
    });
  });

  ipc.handle(IPC.PLUGIN_APPS_EDITOR_CLOSE, async (_evt, raw) => {
    const input = PluginAppsEditorCloseSchema.parse(raw);
    closePluginEditorSession(input.sessionId);
    return { ok: true };
  });

  ipc.handle(IPC.PLUGIN_APPS_EDITOR_FLUSH, async (_evt, raw) => {
    const input = PluginAppsEditorFlushSchema.parse(raw);
    return await flushPluginEditorSession(input.sessionId, input.timeoutMs ?? 1000);
  });

  ipc.handle(IPC.PLUGIN_APPS_EDITOR_SAVE, async (_evt, raw) => {
    const input = PluginAppsEditorSaveSchema.parse(raw);
    return await savePluginEditorSession(input.sessionId);
  });

  ipc.handle(IPC.PLUGIN_APPS_EDITOR_RELOAD, async (_evt, raw) => {
    const input = PluginAppsEditorReloadSchema.parse(raw);
    return reloadPluginEditorSession(input.sessionId);
  });

  /* ── Phase 3 Trusted Worker Control IPC ── */

  ipc.handle(IPC.PLUGIN_APPS_WORKER_ACTION, async (_evt, raw) => {
    const input = PluginAppsWorkerActionSchema.parse(raw);
    if (input.action === "stop") {
      await stopPluginWorker(input.key);
      return { ok: true };
    }
    if (input.action === "restart") {
      await stopPluginWorker(input.key);
      const started = await ensurePluginWorkerStarted(input.key, { resetCrashGuard: true });
      return started.ok ? { ok: true } : { ok: false, error: started.error };
    }
    const started = await ensurePluginWorkerStarted(input.key, { resetCrashGuard: true });
    return started.ok ? { ok: true } : { ok: false, error: started.error };
  });

  /* ── Chat mentions (`chat:mention`, pluginApi 1.1) ── */

  ipc.handle(IPC.PLUGIN_APPS_LIST_MENTIONS, async () => {
    return { mentions: listPluginMentionDescriptors() };
  });

  ipc.handle(IPC.PLUGIN_APPS_SEARCH_MENTION, async (_evt, raw) => {
    const input = PluginAppsSearchMentionSchema.parse(raw);
    return await searchPluginMention(input.pluginKey, input.mentionId, input.query, {
      limit: input.limit,
    });
  });

  ipc.handle(IPC.PLUGIN_APPS_RESOLVE_MENTION, async (_evt, raw) => {
    const input = PluginAppsResolveMentionSchema.parse(raw);
    return await resolvePluginMention(input.pluginKey, input.mentionId, input.itemId);
  });

  /* ── Guest webview → main Host API bridge (registered directly on ipcMain) ── */

  ipcMain.handle(IPC.PLUGIN_HOST_CALL, async (event, raw) => {
    const bound = getBoundPluginFrame(event.sender.id);
    if (!bound) {
      // Fallback: try deriving pluginKey directly from sender URL for early calls
      // before registerFrame finishes (only allows app.readContext / storage / settings)
      let fallbackKey = "";
      let fallbackPlacement: "sidebar" | "mainTab" = "sidebar";
      try {
        const u = new URL(event.sender.getURL());
        if (u.protocol === "mcode-plugin-frame:") {
          fallbackKey = decodeURIComponent(u.hostname);
          if (u.searchParams.get("placement") === "mainTab") {
            fallbackPlacement = "mainTab";
          }
        }
      } catch {
        // ignore
      }
      if (!fallbackKey) {
        return {
          ok: false,
          error: { code: "not_permitted", message: "Unbound plugin frame" },
        };
      }
      const req = (raw ?? {}) as { method?: unknown; params?: unknown; userGesture?: unknown };
      if (typeof req.method !== "string") {
        return {
          ok: false,
          error: { code: "invalid_params", message: "method must be a string" },
        };
      }
      return await dispatchHostApiCall(
        {
          pluginKey: fallbackKey,
          surface: "panel",
          targetId: "default",
          placement: fallbackPlacement,
          userGesture: Boolean(req.userGesture),
        },
        req.method,
        req.params,
        deps,
      );
    }

    const req = (raw ?? {}) as { method?: unknown; params?: unknown; userGesture?: unknown };
    if (typeof req.method !== "string") {
      return {
        ok: false,
        error: { code: "invalid_params", message: "method must be a string" },
      };
    }

    return await dispatchHostApiCall(
      {
        pluginKey: bound.pluginKey,
        surface: bound.surface,
        targetId: bound.targetId,
        placement: bound.placement,
        editorSessionId: bound.editorSessionId,
        userGesture: Boolean(req.userGesture),
      },
      req.method,
      req.params,
      deps,
    );
  });

  ipcMain.on(IPC.PLUGIN_HOST_LOG, (event, raw) => {
    const bound = getBoundPluginFrame(event.sender.id);
    if (!bound) return;
    const payload = (raw ?? {}) as { level?: unknown; message?: unknown };
    const level =
      payload.level === "error" ? "error" : payload.level === "warn" ? "warn" : "info";
    const message = typeof payload.message === "string" ? payload.message.slice(0, 2000) : "";
    if (!message) return;
    if (level === "error") log.warn(`[pluginApp:${bound.pluginKey}] ${message}`);
    pushPluginAppEvent({
      kind: "log",
      entry: {
        pluginKey: bound.pluginKey,
        level,
        message,
        timestamp: Date.now(),
      },
    });
  });
}
