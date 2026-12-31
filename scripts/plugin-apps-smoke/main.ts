/**
 * Comprehensive headless smoke test for Mcode Plugin Platform v2
 * (Phases 1, 2, 2.5, 3 — docs/plugin-platform-v2-plan.md §11).
 */
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  buildPluginAuthorPrompt,
  isCustomEditorReadOnly,
  makePluginPanelTabKey,
  parsePluginPanelTabKey,
  PluginAppManifestSchema,
  shouldHideCustomEditorSourceToggle,
} from "@contracts/pluginApp";
import {
  derivePublisher,
  loadPluginEditorThemes,
  loadPluginSyntaxes,
  loadPluginTerminalThemes,
  resolveContainedFile,
  resolvePluginIconSpec,
  validatePluginAppDirectory,
} from "@main/pluginApp/manifest.js";
import {
  buildApprovalSnapshot,
  computeApprovalFingerprint,
  diffApprovalSnapshots,
} from "@main/pluginApp/approval.js";
import {
  approvePluginApp,
  getAllDataContributions,
  getResolvedPluginApp,
  listPluginApps,
  removeInstalledPluginApp,
  setPluginAppEnabled,
  setPluginAppsRootForTest,
} from "@main/pluginApp/store.js";
import { installPluginAppFromLocal } from "@main/pluginApp/install.js";
import {
  addDevFolder,
  discoverPluginAppsInProject,
  removeDevFolder,
  stopAllDevWatchers,
} from "@main/pluginApp/devFolders.js";
import {
  handlePluginFrameRequest,
  PLUGIN_FRAME_CSP,
  shouldCancelPluginWebRequest,
} from "@main/pluginApp/frameProtocol.js";
import { shutdownTranspilerPool } from "@main/pluginApp/transpiler.js";
import { dispatchHostApiCall, type HostApiDeps } from "@main/pluginApp/hostApi/methods.js";
import {
  applyPluginEditorEdit,
  closePluginEditorSession,
  openPluginEditorSession,
  reloadPluginEditorSession,
  savePluginEditorSession,
} from "@main/pluginApp/editorSessions.js";
import {
  buildSanitizedWorkerEnv,
  callPluginTool,
  callPluginWorker,
  configurePluginWorkerManager,
  ensurePluginWorkerStarted,
  getPluginWorkerStatus,
  listRegisteredPluginTools,
  resolvePluginMention,
  searchPluginMention,
  stopAllPluginWorkers,
  withPluginWorkerStopped,
} from "@main/pluginApp/workerManager.js";
import {
  barePluginToolName,
  buildPluginContextSection,
  buildPluginToolsHostServer,
  isPluginToolsMcpTool,
  isReadOnlyPluginTool,
  listPluginMentionDescriptors,
} from "@main/pluginApp/aiBridge.js";
import { PluginToolsMcpHost } from "@main/pluginApp/pluginToolsMcpHost.js";

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

const workTmp = mkdtempSync(path.join(tmpdir(), "mcode-plugin-apps-smoke-"));
const installRoot = path.join(workTmp, "installed-plugin-apps");
setPluginAppsRootForTest(installRoot);

function writeJson(file: string, data: unknown) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(data, null, 2), "utf8");
}

function writeText(file: string, content: string) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content, "utf8");
}

try {
  console.log("=== Plugin Platform v2 Smoke Suite ===");

  /* ── P1: Manifest, Validation, Publisher, Fingerprint, Data Contributions ── */

  await test("P1: synthetic plugin panel tab key round-trip", () => {
    const key = makePluginPanelTabKey("local.sql-tool", "query-bench");
    assert.equal(key, "plugin-panel:local.sql-tool:query-bench");
    assert.deepEqual(parsePluginPanelTabKey(key), {
      pluginKey: "local.sql-tool",
      panelId: "query-bench",
    });
    assert.equal(parsePluginPanelTabKey("not-a-plugin-tab"), null);
  });

  await test("P1: manifest rejects unknown keys & invalid allowMainTab/defaultPlacement combo", () => {
    const unknownKey = PluginAppManifestSchema.safeParse({
      id: "bad-unknown",
      version: "1.0.0",
      displayName: "Bad",
      execution: "data",
      capabilities: [],
      bogusField: 123,
    });
    assert.equal(unknownKey.success, false);

    const badPlacement = PluginAppManifestSchema.safeParse({
      id: "bad-placement",
      version: "1.0.0",
      displayName: "Bad Placement",
      execution: "sandboxed-ui",
      capabilities: ["ui:panel"],
      panels: [
        {
          id: "sql",
          title: "SQL",
          entry: "panel.html",
          allowMainTab: false,
          defaultPlacement: "mainTab",
        },
      ],
    });
    assert.equal(badPlacement.success, false);

    const goodPlacement = PluginAppManifestSchema.safeParse({
      id: "good-placement",
      version: "1.0.0",
      displayName: "Good Placement",
      execution: "sandboxed-ui",
      capabilities: ["ui:panel"],
      panels: [
        {
          id: "sql",
          title: { zh: "SQL 面板", en: "SQL Panel" },
          entry: "panel.html",
          allowMainTab: true,
          defaultPlacement: "mainTab",
        },
      ],
    });
    assert.equal(goodPlacement.success, true);
  });

  await test("P1: manifest enforces execution tier vs capabilities & contributions", () => {
    const dataWithTerminal = PluginAppManifestSchema.safeParse({
      id: "bad-tier",
      version: "1.0.0",
      displayName: "Bad Tier",
      execution: "data",
      capabilities: ["terminal:send"],
    });
    assert.equal(dataWithTerminal.success, false);

    const workerMissingMain = PluginAppManifestSchema.safeParse({
      id: "no-main",
      version: "1.0.0",
      displayName: "No Main",
      execution: "trusted-worker",
      capabilities: [],
    });
    assert.equal(workerMissingMain.success, false);

    const uiWithMain = PluginAppManifestSchema.safeParse({
      id: "ui-main",
      version: "1.0.0",
      displayName: "UI Main",
      execution: "sandboxed-ui",
      capabilities: [],
      main: "worker.mjs",
    });
    assert.equal(uiWithMain.success, false);
  });

  await test("P1: publisher derivation & reserved names", () => {
    assert.deepEqual(
      derivePublisher("git", "https://github.com/Alice_Dev/mcode-theme.git"),
      { ok: true, publisher: "alice-dev" },
    );
    assert.deepEqual(derivePublisher("marketplace", "AcmeCorp/sql-tool"), {
      ok: true,
      publisher: "acmecorp",
    });
    assert.deepEqual(derivePublisher("local", "/tmp/anything"), {
      ok: true,
      publisher: "local",
    });
    assert.equal(derivePublisher("git", "https://github.com/official/foo.git").ok, false);
    assert.equal(derivePublisher("git", "https://github.com/mcode/foo.git").ok, false);
    assert.equal(derivePublisher("git", "https://github.com/mcode-labs/foo.git").ok, false);
  });

  await test("P1: path containment rejects ../ traversal", () => {
    const dir = path.join(workTmp, "contain-test");
    writeText(path.join(workTmp, "outside.txt"), "secret");
    writeText(path.join(dir, "inside.txt"), "ok");
    assert.ok(resolveContainedFile(dir, "inside.txt"));
    assert.equal(resolveContainedFile(dir, "../outside.txt"), null);
    assert.equal(resolveContainedFile(dir, "/etc/passwd"), null);
  });

  await test("P2: plugin icon resolver supports currentColor SVG mask, raster/color image, builtin, emoji & rejects escape", () => {
    const dir = path.join(workTmp, "icon-test");
    writeText(
      path.join(dir, "mono.svg"),
      `<svg xmlns="http://www.w3.org/2000/svg" stroke="currentColor"><path d="M0 0"/></svg>`,
    );
    writeText(
      path.join(dir, "color.svg"),
      `<svg xmlns="http://www.w3.org/2000/svg" fill="#10b981"><circle r="5"/></svg>`,
    );
    writeText(path.join(workTmp, "outside.svg"), `<svg></svg>`);

    const mono = resolvePluginIconSpec(dir, "mono.svg");
    assert.equal(mono?.kind, "mask");
    assert.ok(mono?.value.startsWith("data:image/svg+xml;base64,"));

    const color = resolvePluginIconSpec(dir, "color.svg");
    assert.equal(color?.kind, "image");
    assert.ok(color?.value.startsWith("data:image/svg+xml;base64,"));

    assert.deepEqual(resolvePluginIconSpec(dir, "database"), { kind: "builtin", value: "database" });
    assert.deepEqual(resolvePluginIconSpec(dir, "✅"), { kind: "text", value: "✅" });
    assert.equal(resolvePluginIconSpec(dir, "../outside.svg"), undefined);
  });

  await test("P1: data-tier plugin install auto-approves & loads editor/terminal themes + Monarch syntax", async () => {
    const srcDir = path.join(workTmp, "fixture-data-pack");
    writeJson(path.join(srcDir, "mcode-plugin.json"), {
      id: "nord-pack",
      version: "1.0.0",
      displayName: { zh: "Nord 套装", en: "Nord Pack" },
      engines: { mcode: ">=0.1.0" },
      execution: "data",
      capabilities: ["themes:apply", "syntaxes:apply"],
      contributes: {
        themes: {
          editor: [{ id: "nord-dark", name: "Nord Dark", path: "themes/editor.json", dark: true }],
          terminal: [{ id: "nord-term", name: "Nord Term", path: "themes/term.json", dark: true }],
        },
        syntaxes: [
          {
            id: "gleam-smoke",
            extensions: [".gleam"],
            path: "syntaxes/gleam.monarch.json",
          },
        ],
      },
    });
    writeJson(path.join(srcDir, "themes/editor.json"), {
      base: "vs-dark",
      inherit: true,
      rules: [{ token: "keyword", foreground: "81a1c1" }],
      colors: { "editor.background": "#2e3440" },
    });
    writeJson(path.join(srcDir, "themes/term.json"), {
      background: "#2e3440",
      foreground: "#d8dee9",
      cursor: "#88c0d0",
    });
    writeJson(path.join(srcDir, "syntaxes/gleam.monarch.json"), {
      tokenizer: { root: [[/\bfn\b/, "keyword"]] },
    });

    // Engines mismatch check
    const badEngine = validatePluginAppDirectory(srcDir, { appVersion: "0.0.1" });
    assert.equal(badEngine.ok, false);

    // Install & verify auto-approve + auto-enable
    const res = await installPluginAppFromLocal(srcDir, { appVersion: "0.1.54" });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.plugin?.key, "local.nord-pack");
    assert.equal(res.plugin?.approved, true);
    assert.equal(res.plugin?.enabled, true);

    const contribs = getAllDataContributions();
    assert.equal(contribs.editorThemes.length, 1);
    assert.equal(contribs.editorThemes[0].id, "local.nord-pack:nord-dark");
    assert.equal(contribs.terminalThemes.length, 1);
    assert.equal(contribs.terminalThemes[0].theme.background, "#2e3440");
    assert.equal(contribs.syntaxes.length, 1);
    assert.equal(contribs.syntaxes[0].id, "gleam-smoke");

    // Verify loaders also work directly
    const r = getResolvedPluginApp("local.nord-pack")!;
    assert.equal(loadPluginEditorThemes(r.info.key, r.info.installPath, r.manifest!).length, 1);
    assert.equal(loadPluginTerminalThemes(r.info.key, r.info.installPath, r.manifest!).length, 1);
    assert.equal(loadPluginSyntaxes(r.info.key, r.info.installPath, r.manifest!).length, 1);

    // Disable drops contributions
    setPluginAppEnabled("local.nord-pack", false);
    assert.equal(getAllDataContributions().editorThemes.length, 0);
    setPluginAppEnabled("local.nord-pack", true);
    assert.equal(getAllDataContributions().editorThemes.length, 1);
  });

  await test("P1: v1 .claude-plugin package is rejected by v2 installer", async () => {
    const v1Dir = path.join(workTmp, "fixture-v1-only");
    writeJson(path.join(v1Dir, ".claude-plugin/plugin.json"), {
      name: "legacy-v1",
      version: "1.0.0",
    });
    const res = await installPluginAppFromLocal(v1Dir);
    assert.equal(res.ok, false);
  });

  await test("P1: approval fingerprint stability & permission-escalation diff", () => {
    const m1 = PluginAppManifestSchema.parse({
      id: "todo-app",
      version: "1.0.0",
      displayName: "Todos",
      execution: "sandboxed-ui",
      capabilities: ["ui:panel", "storage:own"],
      panels: [{ id: "todos", title: "Todos", entry: "panel.html" }],
    });
    const m2Same = PluginAppManifestSchema.parse({
      id: "todo-app",
      version: "1.0.1",
      displayName: "Todos Updated",
      execution: "sandboxed-ui",
      capabilities: ["storage:own", "ui:panel"], // different order → same fingerprint!
      panels: [{ id: "todos", title: "Todos", entry: "panel.html" }],
    });
    const m3Escalated = PluginAppManifestSchema.parse({
      id: "todo-app",
      version: "2.0.0",
      displayName: "Todos Pro",
      execution: "trusted-worker",
      capabilities: ["ui:panel", "storage:own", "terminal:send"],
      panels: [
        { id: "todos", title: "Todos", entry: "panel.html", allowMainTab: true },
        { id: "board", title: "Board", entry: "board.html" },
      ],
      main: "worker.mjs",
    });

    const s1 = buildApprovalSnapshot(m1, "local", "/a");
    const s2 = buildApprovalSnapshot(m2Same, "local", "/a");
    const s3 = buildApprovalSnapshot(m3Escalated, "git", "https://github.com/u/todo");

    assert.equal(computeApprovalFingerprint(s1), computeApprovalFingerprint(s2));
    assert.notEqual(computeApprovalFingerprint(s1), computeApprovalFingerprint(s3));

    const diff = diffApprovalSnapshots(s1, s3);
    assert.deepEqual(diff.executionChanged, { from: "sandboxed-ui", to: "trusted-worker" });
    assert.deepEqual(diff.addedCapabilities, ["terminal:send"]);
    assert.deepEqual(diff.addedPanels, ["board"]);
    assert.equal(diff.addedMainEntry, true);
    assert.equal(diff.sourceChanged, true);
  });

  /* ── P2: Frame Protocol, Transpiler, Network Lockdown, Host API Gate Matrix ── */

  const uiPluginDir = path.join(workTmp, "fixture-ui-panel");
  writeJson(path.join(uiPluginDir, "mcode-plugin.json"), {
    id: "todos-panel",
    version: "1.0.0",
    displayName: { zh: "待办面板", en: "Todo Panel" },
    pluginApi: 1,
    execution: "sandboxed-ui",
    capabilities: ["ui:panel", "storage:own", "settings:own", "shell:openExternal"],
    panels: [
      {
        id: "todos",
        title: { zh: "待办", en: "Todos" },
        entry: "panel.html",
        allowMainTab: true,
        defaultPlacement: "sidebar",
      },
    ],
    settings: [
      { key: "apiUrl", title: "API URL", type: "string", default: "https://example.com" },
      { key: "limit", title: "Limit", type: "number", default: 20 },
    ],
  });
  writeText(path.join(uiPluginDir, "panel.html"), "<!doctype html><html><body>OK</body></html>");
  writeText(
    path.join(uiPluginDir, "app.tsx"),
    `import { greet } from "./util.js";\nexport const msg: string = greet("Mcode");\nexport const el = <div>{msg}</div>;\n`,
  );
  writeText(
    path.join(uiPluginDir, "util.ts"),
    `export function greet(name: string): string { return "Hello " + name; }\n`,
  );
  writeText(path.join(uiPluginDir, "huge.ts"), `export const big = "${"a".repeat(1024 * 1024 + 50)}";\n`);

  await test("P2: sandboxed-ui install awaits approval; dev folder requires approval too", async () => {
    const res = await installPluginAppFromLocal(uiPluginDir);
    assert.equal(res.ok, true, res.error);
    assert.equal(res.plugin?.approved, false);
    assert.equal(res.plugin?.enabled, false);

    // Disabled/unapproved plugin frame request is 403
    const blocked = await handlePluginFrameRequest("mcode-plugin-frame://local.todos-panel/panel.html");
    assert.equal(blocked.status, 403);

    // Approve & enable
    const approved = approvePluginApp("local.todos-panel", res.plugin!.fingerprint, true);
    assert.equal(approved.ok, true);
    assert.equal(approved.plugin?.enabled, true);
  });

  await test("P2: frame protocol serves 200+CSP, blocks ../ with 403, 404 unknown, transpiles TS/TSX, 413 >1MB", async () => {
    const htmlRes = await handlePluginFrameRequest("mcode-plugin-frame://local.todos-panel/panel.html");
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers["Content-Security-Policy"], PLUGIN_FRAME_CSP);
    assert.ok(htmlRes.headers["Content-Security-Policy"].includes("connect-src 'none'"));

    // Path traversal (raw & percent-encoded) → 403
    const esc1 = await handlePluginFrameRequest("mcode-plugin-frame://local.todos-panel/../outside.txt");
    assert.equal(esc1.status, 403);
    const esc2 = await handlePluginFrameRequest("mcode-plugin-frame://local.todos-panel/%2e%2e/outside.txt");
    assert.equal(esc2.status, 403);

    // Unknown plugin key → 404
    const missingPlugin = await handlePluginFrameRequest("mcode-plugin-frame://local.nope/panel.html");
    assert.equal(missingPlugin.status, 404);

    // TSX transpilation + inline source map
    const tsxRes = await handlePluginFrameRequest("mcode-plugin-frame://local.todos-panel/app.tsx");
    assert.equal(tsxRes.status, 200);
    assert.ok(tsxRes.headers["Content-Type"].startsWith("application/javascript"));
    const bodyStr = String(tsxRes.body);
    assert.ok(!bodyStr.includes(": string"), "TS type annotation must be stripped");
    assert.ok(bodyStr.includes("sourceMappingURL=data:application/json;base64,"));

    // Relative .js → .ts module resolution (§5.3)
    const mappedRes = await handlePluginFrameRequest("mcode-plugin-frame://local.todos-panel/util.js");
    assert.equal(mappedRes.status, 200);
    assert.ok(String(mappedRes.body).includes('return "Hello " + name'));

    // >1MB TS file → 413 cap (§5.5)
    const hugeRes = await handlePluginFrameRequest("mcode-plugin-frame://local.todos-panel/huge.ts");
    assert.equal(hugeRes.status, 413);
  });

  await test("P2: webRequest network lockdown predicate blocks all external URLs", () => {
    assert.equal(shouldCancelPluginWebRequest("mcode-plugin-frame://local.todos-panel/panel.html"), false);
    assert.equal(shouldCancelPluginWebRequest("data:image/png;base64,AAAA"), false);
    assert.equal(shouldCancelPluginWebRequest("blob:mcode-plugin-frame://local.todos-panel/123"), false);
    assert.equal(shouldCancelPluginWebRequest("https://evil.example.com/steal"), true);
    assert.equal(shouldCancelPluginWebRequest("http://127.0.0.1:8080/api"), true);
    assert.equal(shouldCancelPluginWebRequest("ws://localhost:9000"), true);
    assert.equal(shouldCancelPluginWebRequest("wss://evil.example.com"), true);
    assert.equal(shouldCancelPluginWebRequest("file:///C:/Windows/win.ini"), true);
  });

  await test("P2: Host API gate matrix (capabilities, strict params, surface, storage cap, gesture)", async () => {
    const deps: HostApiDeps = {
      appVersion: "0.1.54",
      getLocale: () => "zh",
      getColorScheme: () => "dark",
      listProjects: () => [{ id: "p1", name: "demo", path: "/demo" }],
      listSessions: () => [],
      sendTerminalText: () => true,
      openExternalUrl: async () => ({ ok: true }),
    };
    const panelCtx = {
      pluginKey: "local.todos-panel",
      surface: "panel" as const,
      targetId: "todos",
      placement: "mainTab" as const,
    };

    // app.readContext succeeds & reports placement
    const ctxRes = await dispatchHostApiCall(panelCtx, "app.readContext", {}, deps);
    assert.equal(ctxRes.ok, true);
    assert.equal((ctxRes.data as { placement: string }).placement, "mainTab");

    // Unapproved capability → not_permitted
    const noCap = await dispatchHostApiCall(panelCtx, "project.list", {}, deps);
    assert.equal(noCap.ok, false);
    assert.equal(noCap.error?.code, "not_permitted");

    // Surface mismatch (editor method from panel) → not_permitted
    const wrongSurf = await dispatchHostApiCall(panelCtx, "editor.getDocument", {}, deps);
    assert.equal(wrongSurf.ok, false);
    assert.equal(wrongSurf.error?.code, "not_permitted");

    // Strict parameter check (unknown key) → invalid_params
    const badParams = await dispatchHostApiCall(
      panelCtx,
      "storage.get",
      { key: "k1", extraUnknown: true },
      deps,
    );
    assert.equal(badParams.ok, false);
    assert.equal(badParams.error?.code, "invalid_params");

    // storage.set/get/delete + 64KiB cap
    const setOk = await dispatchHostApiCall(
      panelCtx,
      "storage.set",
      { key: "items", value: [{ id: 1, text: "Buy milk" }] },
      deps,
    );
    assert.equal(setOk.ok, true);
    const getOk = await dispatchHostApiCall(panelCtx, "storage.get", { key: "items" }, deps);
    assert.equal(getOk.ok, true);
    assert.deepEqual((getOk.data as { value: unknown }).value, [{ id: 1, text: "Buy milk" }]);

    const tooBig = await dispatchHostApiCall(
      panelCtx,
      "storage.set",
      { key: "big", value: "x".repeat(70 * 1024) },
      deps,
    );
    assert.equal(tooBig.ok, false);
    assert.equal(tooBig.error?.code, "too_large");

    // settings.get/set validation
    const setSettingsBad = await dispatchHostApiCall(
      panelCtx,
      "settings.set",
      { values: { limit: "not-a-number" } },
      deps,
    );
    assert.equal(setSettingsBad.ok, false);
    assert.equal(setSettingsBad.error?.code, "invalid_params");

    const setSettingsOk = await dispatchHostApiCall(
      panelCtx,
      "settings.set",
      { values: { limit: 50 } },
      deps,
    );
    assert.equal(setSettingsOk.ok, true);

    // shell.openExternal requires user gesture
    const noGesture = await dispatchHostApiCall(
      panelCtx,
      "shell.openExternal",
      { url: "https://example.com" },
      deps,
    );
    assert.equal(noGesture.ok, false);
    assert.equal(noGesture.error?.code, "not_permitted");

    const withGesture = await dispatchHostApiCall(
      { ...panelCtx, userGesture: true },
      "shell.openExternal",
      { url: "https://example.com" },
      deps,
    );
    assert.equal(withGesture.ok, true);
  });

  await test("P2: dev folder overrides installed plugin & requires explicit approval", () => {
    const devDir = path.join(workTmp, "dev-override");
    writeJson(path.join(devDir, "mcode-plugin.json"), {
      id: "todos-panel",
      version: "1.1.0-dev",
      displayName: "Todos Dev",
      execution: "sandboxed-ui",
      capabilities: ["ui:panel"],
      panels: [{ id: "todos", title: "Todos Dev", entry: "panel.html" }],
    });
    writeText(path.join(devDir, "panel.html"), "<html>DEV</html>");

    const mounted = addDevFolder(devDir);
    assert.equal(mounted.ok, true, mounted.error);
    assert.equal(mounted.plugin?.isDev, true);
    assert.equal(mounted.plugin?.approved, false);
    assert.equal(mounted.plugin?.enabled, false);

    removeDevFolder(devDir);
    stopAllDevWatchers();
  });

  /* ── P2.5: Custom Editor Document Sync ── */

  await test("P2.5: custom editor session optimistic concurrency, conflict, save & reload", async () => {
    const edPluginDir = path.join(workTmp, "fixture-custom-editor");
    writeJson(path.join(edPluginDir, "mcode-plugin.json"), {
      id: "scene-editor",
      version: "1.0.0",
      displayName: "Scene Editor",
      execution: "sandboxed-ui",
      capabilities: ["ui:editor"],
      customEditors: [
        { id: "scene", extensions: [".scene"], entry: "editor.html", contentKind: "text" },
      ],
    });
    writeText(path.join(edPluginDir, "editor.html"), "<html>editor</html>");
    const inst = await installPluginAppFromLocal(edPluginDir);
    assert.equal(inst.ok, true);
    approvePluginApp("local.scene-editor", inst.plugin!.fingerprint, true);

    const sampleFile = path.join(workTmp, "level.scene");
    writeText(sampleFile, '{"nodes":1}');

    const opened = openPluginEditorSession({
      pluginKey: "local.scene-editor",
      editorId: "scene",
      filePath: sampleFile,
    });
    assert.equal(opened.ok, true);
    assert.equal(opened.version, 1);

    // Valid edit advances version
    const edit1 = applyPluginEditorEdit(opened.sessionId!, 1, '{"nodes":2}');
    assert.equal(edit1.ok, true);
    if (edit1.ok) {
      assert.equal(edit1.version, 2);
      assert.equal(edit1.dirty, true);
    }

    // Stale baseVersion triggers conflict with latest snapshot
    const stale = applyPluginEditorEdit(opened.sessionId!, 1, '{"nodes":99}');
    assert.equal(stale.ok, false);
    if (!stale.ok) {
      assert.equal(stale.code, "conflict");
      assert.equal(stale.details?.latestVersion, 2);
      assert.equal(stale.details?.latestContent, '{"nodes":2}');
    }

    // Save writes to disk
    const saved = await savePluginEditorSession(opened.sessionId!);
    assert.equal(saved.ok, true);
    assert.equal(readFileSync(sampleFile, "utf8"), '{"nodes":2}');

    // External disk edit + reload advances version
    writeText(sampleFile, '{"nodes":42}');
    const reloaded = reloadPluginEditorSession(opened.sessionId!);
    assert.equal(reloaded.ok, true);
    assert.equal(reloaded.version, 3);

    closePluginEditorSession(opened.sessionId!);
  });

  await test("P2.5: custom editor bytes default readOnly & explicit readOnly protocol flag", async () => {
    assert.equal(isCustomEditorReadOnly({ contentKind: "bytes" }), true);
    assert.equal(shouldHideCustomEditorSourceToggle({ contentKind: "bytes" }), true);
    assert.equal(isCustomEditorReadOnly({ contentKind: "bytes", readOnly: false }), false);
    assert.equal(shouldHideCustomEditorSourceToggle({ contentKind: "bytes", readOnly: false }), true);
    assert.equal(isCustomEditorReadOnly({ contentKind: "text" }), false);
    assert.equal(shouldHideCustomEditorSourceToggle({ contentKind: "text" }), false);
    assert.equal(isCustomEditorReadOnly({ contentKind: "text", readOnly: true }), true);
    assert.equal(shouldHideCustomEditorSourceToggle({ contentKind: "text", readOnly: true }), true);

    const binPluginDir = path.join(workTmp, "fixture-bytes-editor");
    writeJson(path.join(binPluginDir, "mcode-plugin.json"), {
      id: "bin-viewers",
      version: "1.0.0",
      displayName: "Binary & ReadOnly Viewers",
      execution: "sandboxed-ui",
      capabilities: ["ui:editor"],
      customEditors: [
        { id: "docx-viewer", extensions: [".docx"], entry: "editor.html", contentKind: "bytes" },
        { id: "bin-editor", extensions: [".bin"], entry: "editor.html", contentKind: "bytes", readOnly: false },
        { id: "ro-text", extensions: [".rotxt"], entry: "editor.html", contentKind: "text", readOnly: true },
      ],
    });
    writeText(path.join(binPluginDir, "editor.html"), "<html>viewer</html>");
    const inst = await installPluginAppFromLocal(binPluginDir);
    assert.equal(inst.ok, true);
    approvePluginApp("local.bin-viewers", inst.plugin!.fingerprint, true);

    // 1) contentKind === "bytes" without readOnly defaults to read-only
    const docxFile = path.join(workTmp, "sample.docx");
    writeFileSync(docxFile, Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    const docxSes = openPluginEditorSession({
      pluginKey: "local.bin-viewers",
      editorId: "docx-viewer",
      filePath: docxFile,
    });
    assert.equal(docxSes.ok, true);
    assert.equal(docxSes.contentKind, "bytes");
    assert.equal(docxSes.readOnly, true);
    const docxEdit = applyPluginEditorEdit(docxSes.sessionId!, 1, Buffer.from([1, 2]).toString("base64"));
    assert.equal(docxEdit.ok, false);
    if (!docxEdit.ok) assert.equal(docxEdit.code, "not_permitted");
    const docxSave = await savePluginEditorSession(docxSes.sessionId!);
    assert.equal(docxSave.ok, false);
    closePluginEditorSession(docxSes.sessionId!);

    // 2) contentKind === "bytes" with explicit readOnly: false stays writable
    const binFile = path.join(workTmp, "data.bin");
    writeFileSync(binFile, Buffer.from([1, 2, 3]));
    const binSes = openPluginEditorSession({
      pluginKey: "local.bin-viewers",
      editorId: "bin-editor",
      filePath: binFile,
    });
    assert.equal(binSes.ok, true);
    assert.equal(binSes.readOnly, false);
    const binEdit = applyPluginEditorEdit(binSes.sessionId!, 1, Buffer.from([4, 5, 6]).toString("base64"));
    assert.equal(binEdit.ok, true);
    const binSave = await savePluginEditorSession(binSes.sessionId!);
    assert.equal(binSave.ok, true);
    assert.deepEqual(readFileSync(binFile), Buffer.from([4, 5, 6]));
    closePluginEditorSession(binSes.sessionId!);

    // 3) contentKind === "text" with explicit readOnly: true is read-only
    const roFile = path.join(workTmp, "notes.rotxt");
    writeText(roFile, "immutable");
    const roSes = openPluginEditorSession({
      pluginKey: "local.bin-viewers",
      editorId: "ro-text",
      filePath: roFile,
    });
    assert.equal(roSes.ok, true);
    assert.equal(roSes.readOnly, true);
    const roEdit = applyPluginEditorEdit(roSes.sessionId!, 1, "changed");
    assert.equal(roEdit.ok, false);
    closePluginEditorSession(roSes.sessionId!);
  });

  /* ── P3: Trusted Worker Env Sanitization & Live Node Worker RPC ── */

  await test("P3: worker env sanitizer strips secrets/DISPLAY/shell-rc and sets GIT_TERMINAL_PROMPT=0", () => {
    const sanitized = buildSanitizedWorkerEnv({
      PATH: "/usr/bin",
      HOME: "/home/dev",
      GITHUB_TOKEN: "ghp_secret",
      OPENAI_API_KEY: "sk-secret",
      DISPLAY: ":0",
      BASH_ENV: "/tmp/evil.sh",
      NODE_OPTIONS: "--require=evil",
    });
    assert.equal(sanitized.PATH, "/usr/bin");
    assert.equal(sanitized.HOME, "/home/dev");
    assert.equal(sanitized.GIT_TERMINAL_PROMPT, "0");
    assert.equal(sanitized.GITHUB_TOKEN, undefined);
    assert.equal(sanitized.OPENAI_API_KEY, undefined);
    assert.equal(sanitized.DISPLAY, undefined);
    assert.equal(sanitized.BASH_ENV, undefined);
    assert.equal(sanitized.NODE_OPTIONS, undefined);
  });

  await test("P3: live trusted-worker process executes SQL-style RPC & disposes cleanly", async () => {
    const workerPluginDir = path.join(workTmp, "fixture-sql-worker");
    writeJson(path.join(workerPluginDir, "mcode-plugin.json"), {
      id: "sql-bench",
      version: "1.0.0",
      displayName: { zh: "SQL 工作台", en: "SQL Bench" },
      execution: "trusted-worker",
      capabilities: ["ui:panel", "storage:own"],
      panels: [
        {
          id: "sql",
          title: "SQL Bench",
          entry: "panel.html",
          allowMainTab: true,
          defaultPlacement: "mainTab",
        },
      ],
      main: "worker.mjs",
    });
    writeText(path.join(workerPluginDir, "panel.html"), "<html>SQL</html>");
    writeText(
      path.join(workerPluginDir, "worker.mjs"),
      `export function activate(bridge) {
  bridge.panels.handle("sql.query", async (params) => {
    return {
      rows: [{ id: 1, sql: params.sql, gitPrompt: process.env.GIT_TERMINAL_PROMPT }],
    };
  });
}\n`,
    );

    const inst = await installPluginAppFromLocal(workerPluginDir);
    assert.equal(inst.ok, true, inst.error);
    approvePluginApp("local.sql-bench", inst.plugin!.fingerprint, true);

    const runnerScript = process.env.PLUGIN_WORKER_RUNNER_PATH;
    assert.ok(runnerScript, "PLUGIN_WORKER_RUNNER_PATH must be provided by run.sh");
    configurePluginWorkerManager({ runnerPath: runnerScript });

    const rpcRes = await callPluginWorker("local.sql-bench", "sql.query", {
      sql: "SELECT 1",
    });
    assert.equal(rpcRes.ok, true, rpcRes.error?.message);
    assert.deepEqual(rpcRes.data, {
      rows: [{ id: 1, sql: "SELECT 1", gitPrompt: "0" }],
    });

    await stopAllPluginWorkers();
  });

  await test("P1: uninstall cleans up disk & listPluginApps reflects removal", () => {
    const before = listPluginApps().length;
    const rem = removeInstalledPluginApp("local.nord-pack");
    assert.equal(rem.ok, true);
    assert.equal(listPluginApps().length, before - 1);
  });

  await test("Authoring: /plugin prompt builder embeds spec & user request", () => {
    const withReq = buildPluginAuthorPrompt("做一个 SQLite 查询工具");
    assert.ok(withReq.includes("mcode-plugin.json"));
    assert.ok(withReq.includes("window.mcode"));
    assert.ok(withReq.includes("trusted-worker"));
    assert.ok(withReq.includes("mcode-plugins/"));
    assert.ok(withReq.includes("做一个 SQLite 查询工具"));

    const emptyReq = buildPluginAuthorPrompt("   ");
    assert.ok(emptyReq.includes("mcode-plugin.json"));
    assert.ok(emptyReq.includes("询问"));
  });

  await test("Authoring: discoverPluginAppsInProject finds mcode-plugins/* and tracks mount state", () => {
    const projRoot = path.join(workTmp, "sample-project");
    const demoDir = path.join(projRoot, "mcode-plugins", "pomodoro");
    writeJson(path.join(demoDir, "mcode-plugin.json"), {
      id: "pomodoro",
      version: "1.0.0",
      displayName: { zh: "番茄钟", en: "Pomodoro" },
      execution: "sandboxed-ui",
      capabilities: ["ui:panel", "storage:own"],
      panels: [{ id: "timer", title: "Pomodoro", entry: "panel.html" }],
    });
    writeText(path.join(demoDir, "panel.html"), "<html>Pomodoro</html>");

    const before = discoverPluginAppsInProject(projRoot);
    assert.equal(before.length, 1);
    assert.equal(before[0]?.id, "pomodoro");
    assert.equal(before[0]?.alreadyMounted, false);
    assert.equal(before[0]?.error, undefined);

    const mounted = addDevFolder(demoDir);
    assert.equal(mounted.ok, true, mounted.error);

    const after = discoverPluginAppsInProject(projRoot);
    assert.equal(after.length, 1);
    assert.equal(after[0]?.alreadyMounted, true);

    removeDevFolder(demoDir);
    stopAllDevWatchers();
  });

  /* ── pluginApi 1.1: chat:mention / chat:tools / panels.reveal / ai:complete ── */

  await test("API 1.1: manifest validates chat:mention/chat:tools/ai:complete & reserved prefixes", () => {
    const valid = PluginAppManifestSchema.safeParse({
      id: "db-test",
      version: "1.0.0",
      displayName: "DB Test",
      execution: "trusted-worker",
      capabilities: ["ui:panel", "chat:mention", "chat:tools", "ai:complete"],
      panels: [{ id: "main", title: "DB", entry: "panel.html" }],
      contributes: {
        mentions: [{ id: "db", prefix: "db", title: { zh: "数据库", en: "DB" } }],
      },
      main: "worker.mjs",
    });
    assert.equal(valid.success, true);

    const reserved = PluginAppManifestSchema.safeParse({
      id: "bad-prefix",
      version: "1.0.0",
      displayName: "Bad",
      execution: "trusted-worker",
      capabilities: ["chat:mention"],
      contributes: {
        mentions: [{ id: "f", prefix: "file", title: "File" }],
      },
      main: "worker.mjs",
    });
    assert.equal(reserved.success, false);

    const missingCap = PluginAppManifestSchema.safeParse({
      id: "missing-cap",
      version: "1.0.0",
      displayName: "Missing",
      execution: "trusted-worker",
      capabilities: [],
      contributes: {
        mentions: [{ id: "db", prefix: "db", title: "DB" }],
      },
      main: "worker.mjs",
    });
    assert.equal(missingCap.success, false);

    const wrongTier = PluginAppManifestSchema.safeParse({
      id: "wrong-tier",
      version: "1.0.0",
      displayName: "Wrong",
      execution: "sandboxed-ui",
      capabilities: ["chat:tools"],
    });
    assert.equal(wrongTier.success, false);
  });

  await test("API 1.1: live worker mentions/tools/abort/reveal + prefix disambiguation + context caps", async () => {
    const dirA = path.join(workTmp, "fixture-db-a");
    writeJson(path.join(dirA, "mcode-plugin.json"), {
      id: "db-a",
      version: "1.0.0",
      displayName: "DB A",
      execution: "trusted-worker",
      capabilities: ["ui:panel", "chat:mention", "chat:tools", "ai:complete"],
      panels: [{ id: "db", title: "DB A", entry: "panel.html" }],
      contributes: {
        mentions: [{ id: "db", prefix: "db", title: { zh: "数据库A", en: "DB A" } }],
      },
      main: "worker.mjs",
    });
    writeText(path.join(dirA, "panel.html"), "<html>DB A</html>");
    writeText(
      path.join(dirA, "worker.mjs"),
      `export function activate(bridge) {
  bridge.mentions.register("db", {
    async search(query) {
      return [
        { id: "tbl:users", label: "users", detail: "q=" + query, group: "Tables", badge: { text: "RO", tone: "info" } },
      ];
    },
    async resolve(id) {
      if (id === "tbl:big") {
        return { contextText: "X".repeat(40000), summary: "big" };
      }
      return { contextText: "CREATE TABLE users (id INT);", summary: "users schema", suggestedTools: ["db_query"] };
    },
  });
  bridge.tools.register(
    { name: "db_query", description: "Readonly query", inputSchema: { type: "object", properties: { sql: { type: "string" } }, required: ["sql"] }, riskLevel: "readonly", activation: "on-mention" },
    async (args, ctx) => {
      if (args.sql === "SLOW") {
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, 5000);
          ctx.signal.addEventListener("abort", () => { clearTimeout(t); reject(new Error("query cancelled")); }, { once: true });
        });
      }
      return { content: "ran:" + args.sql };
    },
  );
  bridge.tools.register(
    { name: "db_propose_write", description: "Propose write", inputSchema: { type: "object", properties: { sql: { type: "string" } } }, riskLevel: "write", activation: "on-mention" },
    async (args) => {
      await bridge.panels.reveal("db", { placement: "sidebar" });
      return { content: "queued:" + args.sql };
    },
  );
}\n`,
    );

    const dirB = path.join(workTmp, "fixture-db-b");
    writeJson(path.join(dirB, "mcode-plugin.json"), {
      id: "db-b",
      version: "1.0.0",
      displayName: "DB B",
      execution: "trusted-worker",
      capabilities: ["chat:mention"],
      contributes: {
        mentions: [{ id: "db", prefix: "db", title: "DB B" }],
      },
      main: "worker.mjs",
    });
    writeText(path.join(dirB, "worker.mjs"), "export function activate() {}\n");

    const instA = await installPluginAppFromLocal(dirA);
    assert.equal(instA.ok, true, instA.error);
    approvePluginApp("local.db-a", instA.plugin!.fingerprint, true);

    const instB = await installPluginAppFromLocal(dirB);
    assert.equal(instB.ok, true, instB.error);
    approvePluginApp("local.db-b", instB.plugin!.fingerprint, true);

    // Prefix collision disambiguation
    const descs = listPluginMentionDescriptors();
    assert.equal(descs.length, 2);
    assert.ok(descs.every((d) => d.needsDisambiguation));
    assert.deepEqual(
      descs.map((d) => d.effectivePrefix).sort(),
      ["db-a.db", "db-b.db"],
    );

    // Reveal hook capture
    const reveals: Array<{ pluginKey: string; panelId: string; placement?: string }> = [];
    const runnerScript = process.env.PLUGIN_WORKER_RUNNER_PATH;
    assert.ok(runnerScript);
    configurePluginWorkerManager({
      runnerPath: runnerScript,
      onPanelReveal: (pluginKey, panelId, placement) => {
        reveals.push({ pluginKey, panelId, placement });
      },
    });

    // Mention search + resolve + 32 KiB truncation
    const searchRes = await searchPluginMention("local.db-a", "db", "usr", { limit: 10 });
    assert.equal(searchRes.ok, true, searchRes.error);
    assert.equal(searchRes.candidates.length, 1);
    assert.equal(searchRes.candidates[0]?.label, "users");
    assert.equal(searchRes.candidates[0]?.badge?.tone, "info");

    const resolveBig = await resolvePluginMention("local.db-a", "db", "tbl:big");
    assert.equal(resolveBig.ok, true);
    assert.equal(resolveBig.result?.truncated, true);
    assert.ok(Buffer.byteLength(resolveBig.result!.contextText, "utf8") < 34 * 1024);

    // Build `<plugin_context>` section + 96 KiB total cap
    const ctxBuilt = await buildPluginContextSection([
      { pluginKey: "local.db-a", mentionId: "db", itemId: "1", label: "a", prefix: "db", contextText: "A".repeat(32000) },
      { pluginKey: "local.db-a", mentionId: "db", itemId: "2", label: "b", prefix: "db", contextText: "B".repeat(32000) },
      { pluginKey: "local.db-a", mentionId: "db", itemId: "3", label: "c", prefix: "db", contextText: "C".repeat(32000) },
      { pluginKey: "local.db-a", mentionId: "db", itemId: "4", label: "d", prefix: "db", contextText: "D".repeat(32000) },
    ]);
    assert.equal(ctxBuilt.truncated, true);
    assert.ok(ctxBuilt.section?.includes("<plugin_context"));

    // Tools activation: hidden without mention, exposed with mention
    const inactiveServer = await buildPluginToolsHostServer("sess-1", []);
    assert.equal(inactiveServer, null);

    const activeServer = await buildPluginToolsHostServer("sess-1", ["local.db-a"]);
    assert.ok(activeServer);
    assert.equal(activeServer.tools.length, 2);
    assert.equal(isReadOnlyPluginTool("mcp__mcode-plugins__plugin_db_a_db_query"), true);
    assert.equal(isReadOnlyPluginTool("mcp__mcode-plugins__plugin_db_a_db_propose_write"), false);

    // Execute readonly tool
    const runOk = await callPluginTool("local.db-a", "db_query", { sql: "SELECT 1" }, { sessionId: "sess-1" });
    assert.equal(runOk.isError, undefined);
    assert.equal(runOk.content, "ran:SELECT 1");

    // Execute write-proposal tool -> triggers panels.reveal
    const propRes = await callPluginTool("local.db-a", "db_propose_write", { sql: "UPDATE t SET x=1" }, { sessionId: "sess-1" });
    assert.equal(propRes.content, "queued:UPDATE t SET x=1");
    assert.equal(reveals.length, 1);
    assert.equal(reveals[0]?.pluginKey, "local.db-a");
    assert.equal(reveals[0]?.panelId, "db");

    // AbortSignal cancellation propagates into worker handler
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 80);
    const abortedRes = await callPluginTool("local.db-a", "db_query", { sql: "SLOW" }, { sessionId: "sess-1", signal: ac.signal });
    assert.equal(abortedRes.isError, true);
    assert.match(abortedRes.content, /abort/i);

    assert.equal(listRegisteredPluginTools("local.db-a").length, 2);
    await stopAllPluginWorkers();
    assert.equal(listRegisteredPluginTools("local.db-a").length, 0);
  });

  await test("API 1.1: `always` tools are advertised without a mention (worker pre-booted) + readonly name matching", async () => {
    // A plugin that only has an always-on tool and is never @mentioned.
    const dirC = path.join(workTmp, "fixture-db-c");
    writeJson(path.join(dirC, "mcode-plugin.json"), {
      id: "db-c",
      version: "1.0.0",
      displayName: "DB C",
      execution: "trusted-worker",
      capabilities: ["chat:tools"],
      main: "worker.mjs",
    });
    writeText(
      path.join(dirC, "worker.mjs"),
      `export function activate(bridge) {
  bridge.tools.register(
    { name: "db_ping", description: "Always-on ping", inputSchema: { type: "object", properties: {} }, riskLevel: "readonly", activation: "always" },
    async () => ({ content: "pong" }),
  );
  bridge.tools.register(
    { name: "db_mutate", description: "Always-on write", inputSchema: { type: "object", properties: {} }, riskLevel: "write", activation: "always" },
    async () => ({ content: "mutated" }),
  );
}
`,
    );
    const instC = await installPluginAppFromLocal(dirC);
    assert.equal(instC.ok, true, instC.error);
    approvePluginApp("local.db-c", instC.plugin!.fingerprint, true);
    await stopAllPluginWorkers();
    assert.equal(getPluginWorkerStatus("local.db-c"), "stopped");

    // No mention at all: db-a's on-mention tools stay hidden, db-c's always tools are
    // exposed because the bridge pre-boots its (stopped) worker to discover them.
    const server = await buildPluginToolsHostServer("sess-2", []);
    assert.ok(server);
    assert.deepEqual(
      server.tools.map((t) => t.name).sort(),
      ["plugin_db_c_db_mutate", "plugin_db_c_db_ping"],
    );
    assert.equal(getPluginWorkerStatus("local.db-c"), "running");
    assert.equal(listRegisteredPluginTools("local.db-c").length, 2);

    // Readonly lookup understands every provider-side spelling of the name.
    assert.equal(isReadOnlyPluginTool("mcp__mcode-plugins__plugin_db_c_db_ping"), true);
    assert.equal(isReadOnlyPluginTool("mcp__mcode_plugins__plugin_db_c_db_ping"), true); // Pi sanitizes `-`
    assert.equal(isReadOnlyPluginTool("mcp_mcode-plugins_plugin_db_c_db_ping"), true); // agy style
    assert.equal(isReadOnlyPluginTool("plugin_db_c_db_ping"), true);
    assert.equal(isReadOnlyPluginTool("mcp__mcode_plugins__plugin_db_c_db_mutate"), false);
    assert.equal(isReadOnlyPluginTool("xplugin_db_c_db_ping"), false);
    assert.equal(barePluginToolName("mcp__mcode_plugins__plugin_db_c_db_ping"), "plugin_db_c_db_ping");

    // Executing an always tool needs no mention either.
    const ping = await callPluginTool("local.db-c", "db_ping", {}, { sessionId: "sess-2" });
    assert.equal(ping.content, "pong");

    await stopAllPluginWorkers();
  });

  await test("API 1.1: ai.complete enforces capability, userGesture, prompt cap, and rate limit", async () => {
    const aiDeps: HostApiDeps = {
      appVersion: "0.1.54",
      getLocale: () => "zh",
      getColorScheme: () => "dark",
      listProjects: () => [],
      listSessions: () => [],
      sendTerminalText: () => false,
      openExternalUrl: async () => ({ ok: true }),
      aiComplete: async ({ prompt }) => ({ ok: true, text: `SQL:${prompt}`, model: "mock-model" }),
    };

    // Denied for plugin without ai:complete
    const deniedCap = await dispatchHostApiCall(
      { pluginKey: "local.db-b", surface: "worker", targetId: "main" },
      "ai.complete",
      { prompt: "list users" },
      aiDeps,
    );
    assert.equal(deniedCap.ok, false);
    assert.equal(deniedCap.error?.code, "not_permitted");

    // Denied from panel without userGesture
    const deniedGesture = await dispatchHostApiCall(
      { pluginKey: "local.db-a", surface: "panel", targetId: "db", userGesture: false },
      "ai.complete",
      { prompt: "list users" },
      aiDeps,
    );
    assert.equal(deniedGesture.ok, false);
    assert.equal(deniedGesture.error?.code, "not_permitted");

    // Too large prompt
    const tooBig = await dispatchHostApiCall(
      { pluginKey: "local.db-a", surface: "panel", targetId: "db", userGesture: true },
      "ai.complete",
      { prompt: "A".repeat(33 * 1024) },
      aiDeps,
    );
    assert.equal(tooBig.ok, false);
    assert.equal(tooBig.error?.code, "too_large");

    // Rate limit: 20 allowed per minute, 21st rejected
    for (let i = 0; i < 20; i++) {
      const okRes = await dispatchHostApiCall(
        { pluginKey: "local.db-a", surface: "panel", targetId: "db", userGesture: true },
        "ai.complete",
        { prompt: `q${i}`, maxTokens: 256, purpose: "generate_sql" },
        aiDeps,
      );
      assert.equal(okRes.ok, true, `call ${i} failed: ${okRes.error?.message}`);
    }
    const rateLimited = await dispatchHostApiCall(
      { pluginKey: "local.db-a", surface: "panel", targetId: "db", userGesture: true },
      "ai.complete",
      { prompt: "q20" },
      aiDeps,
    );
    assert.equal(rateLimited.ok, false);
    assert.equal(rateLimited.error?.code, "rate_limited");
  });

  await test("Uninstall waits for async-disposing trusted worker to exit before deleting files", async () => {
    const dir = path.join(workTmp, "fixture-slow-dispose");
    writeJson(path.join(dir, "mcode-plugin.json"), {
      id: "slow-dispose",
      version: "1.0.0",
      displayName: "Slow Dispose",
      execution: "trusted-worker",
      capabilities: ["ui:panel"],
      panels: [{ id: "main", title: "Main", entry: "panel.html" }],
      main: "worker.mjs",
    });
    writeText(path.join(dir, "panel.html"), "<html>ok</html>");
    writeText(
      path.join(dir, "worker.mjs"),
      `export function activate(bridge) {
  bridge.panels.handle("ping", () => "pong");
  bridge.onDispose(async () => {
    await new Promise((r) => setTimeout(r, 250));
  });
}\n`,
    );

    const installed = await installPluginAppFromLocal(dir);
    assert.equal(installed.ok, true, installed.error);
    const key = installed.plugin!.key;
    const installDir = installed.plugin!.installPath;
    approvePluginApp(key, installed.plugin!.fingerprint, true);

    const ping = await callPluginWorker(key, "ping", {});
    assert.equal(ping.ok, true, ping.error?.message);
    assert.equal(getPluginWorkerStatus(key), "running");

    const startedAt = Date.now();
    const removalPromise = withPluginWorkerStopped(key, () => removeInstalledPluginApp(key));
    const respawnBlocked = await ensurePluginWorkerStarted(key);
    assert.equal(respawnBlocked.ok, false);
    const removed = await removalPromise;
    const elapsedMs = Date.now() - startedAt;

    assert.equal(removed.ok, true, removed.error);
    assert.equal(existsSync(installDir), false, "plugin directory must be removed after worker exit");
    assert.equal(getPluginWorkerStatus(key), "stopped");
    assert.ok(elapsedMs >= 200, `expected uninstall to wait for worker dispose, got ${elapsedMs}ms`);
  });

  await test("Unified PluginToolsMcpHost: routing, activation, approval gate & provider spellings", async () => {
    // Provider-side name spellings across Claude, Pi, Antigravity, OpenCode, Codex
    assert.equal(isPluginToolsMcpTool("mcp__mcode-plugins__plugin_db_query"), true);
    assert.equal(isPluginToolsMcpTool("mcp__mcode_plugins__plugin_db_query"), true);
    assert.equal(isPluginToolsMcpTool("mcp_mcode-plugins_plugin_db_query"), true);
    assert.equal(isPluginToolsMcpTool("mcp_mcode_plugins_plugin_db_query"), true);
    assert.equal(isPluginToolsMcpTool("mcode-plugins:plugin_db_query"), true);
    assert.equal(isPluginToolsMcpTool("mcode-plugins_plugin_db_query"), true);
    assert.equal(isPluginToolsMcpTool("mcode-plugins/plugin_db_query"), true);
    assert.equal(isPluginToolsMcpTool("Bash"), false);
    assert.equal(isPluginToolsMcpTool("mcp__mcode-desktop__click"), false);
    assert.equal(isPluginToolsMcpTool("mcp__mcode-plugins__xplugin_bad"), false);

    const calls: Array<{ name: string; sessionId: string; args: Record<string, unknown> }> = [];
    const approvals: Array<{ toolName: string; description?: string }> = [];
    const host = new PluginToolsMcpHost({
      listTools: () => [
        {
          pluginKey: "local.todos",
          pluginId: "todos",
          qualifiedName: "plugin_todos_list",
          def: {
            name: "list",
            description: "List tasks",
            inputSchema: { type: "object", properties: {} },
            riskLevel: "readonly",
            activation: "always",
          },
        },
        {
          pluginKey: "local.db",
          pluginId: "db",
          qualifiedName: "plugin_db_query",
          def: {
            name: "query",
            description: "Run read SQL",
            inputSchema: { type: "object", properties: { sql: { type: "string" } } },
            riskLevel: "readonly",
            activation: "on-mention",
          },
        },
        {
          pluginKey: "local.db",
          pluginId: "db",
          qualifiedName: "plugin_db_exec",
          def: {
            name: "exec",
            description: "Run write SQL",
            inputSchema: { type: "object", properties: { sql: { type: "string" } } },
            riskLevel: "write",
            activation: "on-mention",
          },
        },
      ],
      callTool: async (entry, args, opts) => {
        calls.push({ name: entry.qualifiedName, sessionId: opts.sessionId, args });
        return { content: `ok:${entry.qualifiedName}:${JSON.stringify(args)}` };
      },
    });

    try {
      const sUrl = await host.getSessionUrl("sess-u1");
      const pUrl = await host.getProviderUrl("opencode-sdk");

      const rpc = async (url: string, payload: unknown, opts?: { method?: string; headers?: Record<string, string> }) =>
        fetch(url, {
          method: opts?.method ?? "POST",
          headers: { "content-type": "application/json", ...opts?.headers },
          ...(opts?.method && opts.method !== "POST" ? {} : { body: JSON.stringify(payload) }),
        });

      // Stateless HTTP contract & security checks
      assert.equal((await rpc(sUrl, null, { method: "GET" })).status, 405);
      assert.equal((await rpc(sUrl, null, { method: "DELETE" })).status, 204);
      assert.equal((await rpc(sUrl, { jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
      const badTokenUrl = sUrl.replace(/\/[a-f0-9]{48}\//, "/000000000000000000000000000000000000000000000000/");
      assert.equal((await rpc(badTokenUrl, { jsonrpc: "2.0", id: 1, method: "ping" })).status, 404);

      // Register session with no mentions yet & default (undefined) permission mode
      let mentioned: string[] = [];
      let permMode: "default" | "bypassPermissions" | undefined = undefined;
      let alwaysAllowed = new Set<string>();
      let nextApprove = false;
      host.registerSession({
        sessionId: "sess-u1",
        providerId: "opencode-sdk",
        getActivePluginToolKeys: () => mentioned,
        getPermissionMode: () => permMode,
        isToolAlwaysAllowed: (name) => alwaysAllowed.has(name),
        requestApproval: async (req) => {
          approvals.push({ toolName: req.toolName, description: req.description });
          return { allow: nextApprove, reason: nextApprove ? undefined : "blocked" };
        },
      });

      // /s/: only `always` tools listed before mention
      const sListBefore = await (await rpc(sUrl, { jsonrpc: "2.0", id: 1, method: "tools/list" })).json() as {
        result: { tools: Array<{ name: string }> };
      };
      assert.deepEqual(sListBefore.result.tools.map((t) => t.name), ["plugin_todos_list"]);

      // /p/ with ?v= hash: advertises ALL tools upfront for process-shared providers
      const pList = await (await rpc(`${pUrl}?v=abc123`, { jsonrpc: "2.0", id: 2, method: "tools/list" })).json() as {
        result: { tools: Array<{ name: string }> };
      };
      assert.deepEqual(
        pList.result.tools.map((t) => t.name).sort(),
        ["plugin_db_exec", "plugin_db_query", "plugin_todos_list"],
      );

      // `readonly` `always` tool auto-approves even when mode === undefined
      const readonlyRes = await (await rpc(sUrl, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "plugin_todos_list", arguments: {} },
      })).json() as { result: { isError?: boolean; content: Array<{ text: string }> } };
      assert.equal(readonlyRes.result.isError, undefined);
      assert.equal(readonlyRes.result.content[0].text, "ok:plugin_todos_list:{}");
      assert.equal(approvals.length, 0);

      // `on-mention` tool rejected on /p/ before mention
      const unmentionedCall = await (await rpc(`${pUrl}?v=abc123`, {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "plugin_db_query", arguments: { sql: "SELECT 1" } },
      })).json() as { result: { isError?: boolean; content: Array<{ text: string }> } };
      assert.equal(unmentionedCall.result.isError, true);
      assert.match(unmentionedCall.result.content[0].text, /@/);

      // Mention `local.db` → /s/ now lists its tools & readonly executes via /p/
      mentioned = ["local.db"];
      const sListAfter = await (await rpc(sUrl, { jsonrpc: "2.0", id: 5, method: "tools/list" })).json() as {
        result: { tools: Array<{ name: string }> };
      };
      assert.deepEqual(
        sListAfter.result.tools.map((t) => t.name).sort(),
        ["plugin_db_exec", "plugin_db_query", "plugin_todos_list"],
      );
      const dbRead = await (await rpc(`${pUrl}?v=abc123`, {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "plugin_db_query", arguments: { sql: "SELECT 1" } },
      })).json() as { result: { isError?: boolean } };
      assert.equal(dbRead.result.isError, undefined);
      assert.equal(approvals.length, 0);

      // `write` tool denied when approval returns false
      nextApprove = false;
      const writeDenied = await (await rpc(`${pUrl}?v=abc123`, {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "plugin_db_exec", arguments: { sql: "DELETE FROM t" } },
      })).json() as { result: { isError?: boolean; content: Array<{ text: string }> } };
      assert.equal(writeDenied.result.isError, true);
      assert.equal(writeDenied.result.content[0].text, "blocked");
      assert.equal(approvals.length, 1);
      assert.equal(approvals[0].toolName, "plugin_db_exec");

      // `write` tool allowed when approval returns true
      nextApprove = true;
      const writeAllowed = await (await rpc(`${pUrl}?v=abc123`, {
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: { name: "plugin_db_exec", arguments: { sql: "INSERT INTO t VALUES (1)" } },
      })).json() as { result: { isError?: boolean } };
      assert.equal(writeAllowed.result.isError, undefined);
      assert.equal(approvals.length, 2);

      // `write` tool skips prompt when always-allowed or bypassPermissions
      alwaysAllowed.add("plugin_db_exec");
      const writeAlways = await (await rpc(sUrl, {
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { name: "plugin_db_exec", arguments: { sql: "UPDATE t SET x=1" } },
      })).json() as { result: { isError?: boolean } };
      assert.equal(writeAlways.result.isError, undefined);
      assert.equal(approvals.length, 2);

      alwaysAllowed.clear();
      permMode = "bypassPermissions";
      const writeBypass = await (await rpc(sUrl, {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "plugin_db_exec", arguments: { sql: "UPDATE t SET x=2" } },
      })).json() as { result: { isError?: boolean } };
      assert.equal(writeBypass.result.isError, undefined);
      assert.equal(approvals.length, 2);

      // Fail-closed when no approval bridge is registered
      host.registerSession({
        sessionId: "sess-no-bridge",
        providerId: "codex-sdk",
        getActivePluginToolKeys: () => ["local.db"],
        getPermissionMode: () => undefined,
      });
      const noBridgeUrl = await host.getSessionUrl("sess-no-bridge");
      const failClosed = await (await rpc(noBridgeUrl, {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "plugin_db_exec", arguments: { sql: "DROP TABLE t" } },
      })).json() as { result: { isError?: boolean; content: Array<{ text: string }> } };
      assert.equal(failClosed.result.isError, true);
      assert.match(failClosed.result.content[0].text, /Approval bridge unavailable/);

      assert.equal(calls.length, 5);
    } finally {
      await host.close();
    }
  });

  await test("API 1.2: notifications:webhook enforces capability, gesture, size caps & rate limit", async () => {
    const dir = path.join(workTmp, "fixture-webhook-plugin");
    writeJson(path.join(dir, "mcode-plugin.json"), {
      id: "alert-helper",
      version: "1.0.0",
      displayName: { zh: "告警助手", en: "Alert Helper" },
      execution: "sandboxed-ui",
      capabilities: ["ui:panel", "notifications:webhook"],
      panels: [{ id: "main", title: "Alerts", entry: "panel.html" }],
    });
    writeText(path.join(dir, "panel.html"), "<html>ok</html>");
    const installed = await installPluginAppFromLocal(dir);
    assert.equal(installed.ok, true, installed.error);
    const key = installed.plugin!.key;
    approvePluginApp(key, installed.plugin!.fingerprint, true);

    const sentPayloads: Array<{ pluginKey: string; pluginName: string; title: string; channelIds?: string[] }> = [];
    const whDeps: HostApiDeps = {
      appVersion: "0.1.0",
      getLocale: () => "zh",
      getColorScheme: () => "dark",
      listProjects: () => [],
      listSessions: () => [],
      sendTerminalText: () => false,
      openExternalUrl: async () => ({ ok: true }),
      listWebhookChannels: () => [{ id: "wh_1", name: "Ops DingTalk", kind: "dingtalk" }],
      sendWebhook: async (input) => {
        sentPayloads.push({
          pluginKey: input.pluginKey,
          pluginName: input.pluginName,
          title: input.title,
          channelIds: input.channelIds,
        });
        return {
          sent: 1,
          failed: 0,
          results: [{ channelId: "wh_1", channelName: "Ops DingTalk", ok: true }],
        };
      },
    };

    // Denied for plugin without notifications:webhook
    const deniedCap = await dispatchHostApiCall(
      { pluginKey: "local.db-b", surface: "worker", targetId: "main" },
      "notifications.listWebhooks",
      {},
      whDeps,
    );
    assert.equal(deniedCap.ok, false);
    assert.equal(deniedCap.error?.code, "not_permitted");

    // List returns channel metadata without URL/secret
    const listed = await dispatchHostApiCall(
      { pluginKey: key, surface: "panel", targetId: "main" },
      "notifications.listWebhooks",
      {},
      whDeps,
    );
    assert.equal(listed.ok, true, listed.error?.message);
    assert.deepEqual(listed.data, { channels: [{ id: "wh_1", name: "Ops DingTalk", kind: "dingtalk" }] });

    // Panel send without userGesture is rejected
    const noGesture = await dispatchHostApiCall(
      { pluginKey: key, surface: "panel", targetId: "main", userGesture: false },
      "notifications.sendWebhook",
      { title: "Hi", markdown: "Body" },
      whDeps,
    );
    assert.equal(noGesture.ok, false);
    assert.equal(noGesture.error?.code, "not_permitted");

    // Oversized body rejected
    const tooBig = await dispatchHostApiCall(
      { pluginKey: key, surface: "panel", targetId: "main", userGesture: true },
      "notifications.sendWebhook",
      { title: "Hi", markdown: "X".repeat(9 * 1024) },
      whDeps,
    );
    assert.equal(tooBig.ok, false);
    assert.equal(tooBig.error?.code, "too_large");

    // Rate limit: 10 allowed per minute, 11th rejected
    for (let i = 0; i < 10; i++) {
      const res = await dispatchHostApiCall(
        { pluginKey: key, surface: "panel", targetId: "main", userGesture: true },
        "notifications.sendWebhook",
        { channelId: "wh_1", title: `Alert ${i}`, markdown: `Detail ${i}` },
        whDeps,
      );
      assert.equal(res.ok, true, `send ${i} failed: ${res.error?.message}`);
    }
    assert.equal(sentPayloads.length, 10);
    assert.equal(sentPayloads[0].pluginName, "告警助手");
    assert.deepEqual(sentPayloads[0].channelIds, ["wh_1"]);

    const limited = await dispatchHostApiCall(
      { pluginKey: key, surface: "worker", targetId: "main" },
      "notifications.sendWebhook",
      { title: "Alert 10", markdown: "Detail 10" },
      whDeps,
    );
    assert.equal(limited.ok, false);
    assert.equal(limited.error?.code, "rate_limited");
  });

  console.log(`\nALL ${passed} PLUGIN-APPS SMOKE TESTS PASSED`);
} finally {
  stopAllDevWatchers();
  shutdownTranspilerPool();
  await stopAllPluginWorkers();
  rmSync(workTmp, { recursive: true, force: true });
}
