/**
 * Comprehensive headless smoke test for Mcode Plugin Platform v2
 * (Phases 1, 2, 2.5, 3 — docs/plugin-platform-v2-plan.md §11).
 */
import assert from "node:assert/strict";
import {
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
  makePluginPanelTabKey,
  parsePluginPanelTabKey,
  PluginAppManifestSchema,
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
  callPluginWorker,
  configurePluginWorkerManager,
  stopAllPluginWorkers,
} from "@main/pluginApp/workerManager.js";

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

  console.log(`\nALL ${passed} PLUGIN-APPS SMOKE TESTS PASSED`);
} finally {
  stopAllDevWatchers();
  shutdownTranspilerPool();
  await stopAllPluginWorkers();
  rmSync(workTmp, { recursive: true, force: true });
}
