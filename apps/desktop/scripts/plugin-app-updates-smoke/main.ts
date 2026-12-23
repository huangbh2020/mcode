/**
 * Plugin Platform v2 — source re-sync + git update check smoke.
 *
 * Drives the REAL install / store / updates modules against local git repos
 * (file:// transport, no network):
 *
 *  [1] Local-folder install is a snapshot copy: a source edit is invisible to
 *      the installed copy until `resyncPluginAppFromSource`, which pulls it in
 *      and keeps approval + enabled state when the manifest is unchanged.
 *  [2] Resync with a manifest capability change → fingerprint changes →
 *      needs re-approval and the plugin is disabled (existing §4.2 rules).
 *  [3] Resync rejections: unknown key, non-local source, missing source folder.
 *  [4] Git install records the cloned commit / url / ref. `ls-remote` SHA
 *      match → no update, no clone. New commit with a version bump → hasUpdate
 *      + latestVersion. `updateInstalledPluginApp` → commit + version advance;
 *      re-check → up to date.
 *  [5] Branch-pinned install tracks that branch only.
 *  [6] Legacy records (no installedCommit) fall back to manifest version
 *      compare; legacy sourceIdentity `<url>#<subpath>` derives url + subpath.
 *  [7] Check results are cached per record signature (60s) and invalidated
 *      when any install record changes. Local installs are never checked;
 *      marketplace records without a URL are reported as skipped.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { installPluginAppFromGit, installPluginAppFromLocal } from "@main/pluginApp/install.js";
import {
  checkPluginAppUpdates,
  resyncPluginAppFromSource,
  updateInstalledPluginApp,
} from "@main/pluginApp/updates.js";
import {
  findInstalledRecord,
  getPluginAppsRoot,
  listPluginApps,
  readEnabledKeys,
  readInstalledRecords,
  setPluginAppsRootForTest,
  writeInstalledRecords,
} from "@main/pluginApp/store.js";

let pass = 0;
let fail = 0;
function ok(cond: unknown, msg: string): void {
  if (cond) {
    pass++;
    console.log(`  ok   ${msg}`);
  } else {
    fail++;
    console.log(`  FAIL ${msg}`);
  }
}
function eq(a: unknown, b: unknown, msg: string): void {
  ok(
    a === b,
    `${msg} (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`,
  );
}

const APP_VERSION = "99.0.0";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function writePlugin(
  dir: string,
  manifest: Record<string, unknown>,
  files: Record<string, string> = {},
): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "mcode-plugin.json"), JSON.stringify(manifest, null, 2));
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(dir, rel);
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p, content);
  }
}

function initRepo(dir: string): void {
  git(dir, "init", "-q");
  git(dir, "config", "user.email", "smoke@mcode.local");
  git(dir, "config", "user.name", "smoke");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
}

function commitAll(dir: string, msg: string): string {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", msg);
  return git(dir, "rev-parse", "HEAD").toLowerCase();
}

const scratch = path.join(os.tmpdir(), `mcode-pa-updates-${Date.now()}`);
rmSync(scratch, { recursive: true, force: true });
mkdirSync(scratch, { recursive: true });
setPluginAppsRootForTest(path.join(scratch, "plugin-apps"));

async function main(): Promise<void> {
  /* ───────────────────────── [1] local install → resync ───────────────────────── */
  console.log("\n[1] local-folder install is a snapshot; resync pulls source edits");
  const srcAlpha = path.join(scratch, "src-alpha");
  writePlugin(
    srcAlpha,
    { id: "alpha", version: "1.0.0", displayName: "Alpha", execution: "data" },
    { "notes.txt": "v1" },
  );
  const instAlpha = await installPluginAppFromLocal(srcAlpha, { appVersion: APP_VERSION });
  ok(instAlpha.ok, "local install succeeds");
  ok(instAlpha.plugin?.approved && instAlpha.plugin?.enabled, "data tier auto-approved + enabled");
  const alphaKey = instAlpha.plugin?.key ?? "";
  eq(alphaKey, "local.alpha", "key is local.<id>");
  const alphaRec = findInstalledRecord(alphaKey);
  eq(alphaRec?.sourceKind, "local", "record sourceKind = local");
  eq(alphaRec?.sourceIdentity, path.resolve(srcAlpha), "record sourceIdentity = resolved source dir");
  eq(alphaRec?.installedCommit, null, "local install records no commit");
  eq(alphaRec?.sourceUrl, null, "local install records no sourceUrl");

  const alphaInstalledNotes = path.join(getPluginAppsRoot(), alphaKey, "notes.txt");
  eq(readFileSync(alphaInstalledNotes, "utf8"), "v1", "installed copy has source content");
  writeFileSync(path.join(srcAlpha, "notes.txt"), "v2");
  eq(readFileSync(alphaInstalledNotes, "utf8"), "v1", "source edit is invisible to the installed copy");

  const rs1 = await resyncPluginAppFromSource(alphaKey, { appVersion: APP_VERSION });
  ok(rs1.ok, "resync succeeds");
  eq(readFileSync(alphaInstalledNotes, "utf8"), "v2", "resync pulled the source edit into the install");
  const alphaAfter = listPluginApps().find((p) => p.key === alphaKey);
  ok(
    alphaAfter?.approved && alphaAfter?.enabled && !alphaAfter.needsReapproval,
    "code-only change keeps approval + enabled state",
  );

  /* ───────────────────────── [2] manifest change → re-approval ───────────────────────── */
  console.log("\n[2] resync with a manifest capability change gates on re-approval");
  // data tier only admits themes/syntaxes contributions; a new syntax therefore
  // is the smallest valid manifest change that alters the approval fingerprint.
  writePlugin(
    srcAlpha,
    {
      id: "alpha",
      version: "1.1.0",
      displayName: "Alpha",
      execution: "data",
      capabilities: ["syntaxes:apply"],
      contributes: {
        syntaxes: [{ id: "alpha-lang", extensions: [".alpha"], path: "syntaxes/alpha.json" }],
      },
    },
    { "notes.txt": "v2", "syntaxes/alpha.json": "{}" },
  );
  const rs2 = await resyncPluginAppFromSource(alphaKey, { appVersion: APP_VERSION });
  ok(rs2.ok, `resync succeeds (${rs2.error ?? ""})`);
  ok(rs2.plugin?.needsReapproval, "new capability → needsReapproval");
  ok(!rs2.plugin?.enabled, "plugin disabled until re-approved");
  ok(!readEnabledKeys().includes(alphaKey), "key removed from enabled set");
  const alphaNow = listPluginApps().find((p) => p.key === alphaKey);
  eq(alphaNow?.version, "1.1.0", "version advanced in resolved info");

  /* ───────────────────────── [3] resync rejections ───────────────────────── */
  console.log("\n[3] resync rejections");
  const rsNone = await resyncPluginAppFromSource("nope.nothing", { appVersion: APP_VERSION });
  ok(!rsNone.ok && /not found/.test(rsNone.error ?? ""), "unknown key rejected");

  const srcGone = path.join(scratch, "src-gone");
  writePlugin(srcGone, { id: "gone", version: "1.0.0", displayName: "Gone", execution: "data" });
  const instGone = await installPluginAppFromLocal(srcGone, { appVersion: APP_VERSION });
  ok(instGone.ok, "second local install succeeds");
  rmSync(srcGone, { recursive: true, force: true });
  const rsGone = await resyncPluginAppFromSource(instGone.plugin?.key ?? "", {
    appVersion: APP_VERSION,
  });
  ok(!rsGone.ok && /no longer exists/.test(rsGone.error ?? ""), "missing source folder rejected");

  /* ───────────────────────── [4] git install → check → update ───────────────────────── */
  console.log("\n[4] git install records commit; check compares SHA; update advances");
  const repoBeta = path.join(scratch, "repo-beta");
  writePlugin(
    repoBeta,
    { id: "beta", version: "1.0.0", displayName: "Beta", execution: "data" },
    { "index.txt": "one" },
  );
  initRepo(repoBeta);
  const betaUrl = pathToFileURL(repoBeta).href;
  const betaHead0 = git(repoBeta, "rev-parse", "HEAD").toLowerCase();

  const instBeta = await installPluginAppFromGit(betaUrl, undefined, { appVersion: APP_VERSION });
  ok(instBeta.ok, `git install succeeds (${instBeta.error ?? ""})`);
  const betaKey = instBeta.plugin?.key ?? "";
  const betaRec = findInstalledRecord(betaKey);
  eq(betaRec?.sourceKind, "git", "record sourceKind = git");
  eq(betaRec?.installedCommit, betaHead0, "record installedCommit = cloned HEAD");
  eq(betaRec?.sourceUrl, betaUrl, "record sourceUrl = install url");
  eq(betaRec?.ref, null, "record ref = null (default branch)");
  eq(betaRec?.sourceSubpath, null, "record sourceSubpath = null (repo root)");
  ok(instBeta.plugin?.approved && instBeta.plugin?.enabled, "git data-tier install auto-approved");
  eq(instBeta.plugin?.installedCommit, betaHead0, "PluginAppInfo exposes installedCommit");

  const rsBeta = await resyncPluginAppFromSource(betaKey, { appVersion: APP_VERSION });
  ok(
    !rsBeta.ok && /local folder/.test(rsBeta.error ?? ""),
    "resync rejects a git-sourced install",
  );

  const chk1 = await checkPluginAppUpdates({ force: true, appVersion: APP_VERSION });
  ok(chk1.ok, "check (same SHA) reports ok");
  const betaChk1 = chk1.results.find((r) => r.key === betaKey);
  ok(betaChk1, "git plugin appears in results");
  eq(betaChk1?.hasUpdate, false, "same SHA → hasUpdate false");
  eq(betaChk1?.latestCommit, betaHead0, "latestCommit = remote HEAD");
  eq(betaChk1?.currentVersion, "1.0.0", "currentVersion from installed manifest");
  ok(betaChk1?.latestVersion === undefined, "no clone happened → no latestVersion");

  // New commit with a version bump.
  writePlugin(
    repoBeta,
    { id: "beta", version: "1.1.0", displayName: "Beta", execution: "data" },
    { "index.txt": "two" },
  );
  const betaHead1 = commitAll(repoBeta, "bump 1.1.0");
  const chk2 = await checkPluginAppUpdates({ force: true, appVersion: APP_VERSION });
  const betaChk2 = chk2.results.find((r) => r.key === betaKey);
  eq(betaChk2?.hasUpdate, true, "new commit → hasUpdate true");
  eq(betaChk2?.latestCommit, betaHead1, "latestCommit = new remote HEAD");
  eq(betaChk2?.latestVersion, "1.1.0", "latestVersion read from the cloned manifest");
  eq(betaChk2?.currentVersion, "1.0.0", "currentVersion still the installed one");

  const upd = await updateInstalledPluginApp(betaKey, { appVersion: APP_VERSION });
  ok(upd.ok, `update succeeds (${upd.error ?? ""})`);
  eq(upd.plugin?.version, "1.1.0", "installed version advanced");
  eq(findInstalledRecord(betaKey)?.installedCommit, betaHead1, "record commit advanced");
  eq(
    readFileSync(path.join(getPluginAppsRoot(), betaKey, "index.txt"), "utf8"),
    "two",
    "installed copy has the new file content",
  );
  ok(upd.plugin?.approved && upd.plugin?.enabled, "fingerprint unchanged → approval preserved");

  const chk3 = await checkPluginAppUpdates({ force: true, appVersion: APP_VERSION });
  const betaChk3 = chk3.results.find((r) => r.key === betaKey);
  eq(betaChk3?.hasUpdate, false, "after update → hasUpdate false");
  eq(betaChk3?.latestVersion, undefined, "after update no clone needed");

  // Commit WITHOUT a version bump: SHA still detects it (the reason SHA is the
  // detection signal and version is only for display).
  writeFileSync(path.join(repoBeta, "index.txt"), "three");
  const betaHead2 = commitAll(repoBeta, "fix without version bump");
  const chk4 = await checkPluginAppUpdates({ force: true, appVersion: APP_VERSION });
  const betaChk4 = chk4.results.find((r) => r.key === betaKey);
  eq(betaChk4?.hasUpdate, true, "commit without version bump → hasUpdate true (SHA signal)");
  eq(betaChk4?.latestVersion, "1.1.0", "latestVersion equals currentVersion (informational only)");

  /* ───────────────────────── [5] branch pin ───────────────────────── */
  console.log("\n[5] branch-pinned install tracks only that branch");
  const repoGamma = path.join(scratch, "repo-gamma");
  writePlugin(
    repoGamma,
    { id: "gamma", version: "1.0.0", displayName: "Gamma", execution: "data" },
    { "g.txt": "main-0" },
  );
  initRepo(repoGamma);
  git(repoGamma, "checkout", "-q", "-b", "stable");
  const gammaUrl = pathToFileURL(repoGamma).href;
  const instGamma = await installPluginAppFromGit(gammaUrl, "stable", { appVersion: APP_VERSION });
  ok(instGamma.ok, `branch-pinned install succeeds (${instGamma.error ?? ""})`);
  const gammaKey = instGamma.plugin?.key ?? "";
  eq(findInstalledRecord(gammaKey)?.ref, "stable", "record ref = stable");
  const gammaStable0 = git(repoGamma, "rev-parse", "HEAD").toLowerCase();

  // Commit on main only: stable unchanged → no update.
  git(repoGamma, "checkout", "-q", "-");
  // (first checkout - goes back to the default branch; name is whatever git chose)
  writeFileSync(path.join(repoGamma, "g.txt"), "main-1");
  commitAll(repoGamma, "main moves");
  const chkG1 = await checkPluginAppUpdates({ force: true, appVersion: APP_VERSION });
  const gammaChk1 = chkG1.results.find((r) => r.key === gammaKey);
  eq(gammaChk1?.hasUpdate, false, "default branch moved, pinned branch did not → no update");
  eq(gammaChk1?.latestCommit, gammaStable0, "ls-remote resolved the pinned branch's SHA");

  git(repoGamma, "checkout", "-q", "stable");
  writeFileSync(path.join(repoGamma, "g.txt"), "stable-1");
  const gammaStable1 = commitAll(repoGamma, "stable moves");
  const chkG2 = await checkPluginAppUpdates({ force: true, appVersion: APP_VERSION });
  const gammaChk2 = chkG2.results.find((r) => r.key === gammaKey);
  eq(gammaChk2?.hasUpdate, true, "pinned branch moved → hasUpdate true");
  eq(gammaChk2?.latestCommit, gammaStable1, "latestCommit = pinned branch HEAD");
  const updGamma = await updateInstalledPluginApp(gammaKey, { appVersion: APP_VERSION });
  ok(updGamma.ok, `branch-pinned update succeeds (${updGamma.error ?? ""})`);
  eq(
    readFileSync(path.join(getPluginAppsRoot(), gammaKey, "g.txt"), "utf8"),
    "stable-1",
    "updated copy came from the pinned branch",
  );

  /* ───────────────────────── [6] legacy records ───────────────────────── */
  console.log("\n[6] legacy records: no commit → version compare; <url>#<sub> derives source");
  // Strip beta's commit/treeSha to simulate a record written before these fields existed.
  const legacy = readInstalledRecords().map((r) =>
    r.key === betaKey
      ? { ...r, installedCommit: undefined, installedTreeSha: undefined, sourceUrl: undefined }
      : r,
  );
  writeInstalledRecords(legacy);
  // SHA differs (betaHead2 vs installed betaHead1) but version is unchanged →
  // legacy fallback must say "no update" because it can only compare versions.
  const chkL1 = await checkPluginAppUpdates({ force: true, appVersion: APP_VERSION });
  const betaL1 = chkL1.results.find((r) => r.key === betaKey);
  eq(betaL1?.hasUpdate, false, "legacy record: same version → hasUpdate false");
  eq(betaL1?.latestVersion, "1.1.0", "legacy record: clone was performed to read the version");
  ok(betaL1?.currentCommit === undefined, "legacy record: no currentCommit reported");
  // Bump the version → legacy compare flips.
  writePlugin(
    repoBeta,
    { id: "beta", version: "2.0.0", displayName: "Beta", execution: "data" },
    { "index.txt": "four" },
  );
  commitAll(repoBeta, "bump 2.0.0");
  const chkL2 = await checkPluginAppUpdates({ force: true, appVersion: APP_VERSION });
  const betaL2 = chkL2.results.find((r) => r.key === betaKey);
  eq(betaL2?.hasUpdate, true, "legacy record: version bump → hasUpdate true");
  eq(betaL2?.latestVersion, "2.0.0", "legacy record: latestVersion from clone");

  // Multi-plugin repo: plugin lives in a subdir; legacy identity is `<url>#<sub>`.
  const repoMulti = path.join(scratch, "repo-multi");
  writePlugin(
    path.join(repoMulti, "plugins", "delta"),
    { id: "delta", version: "1.0.0", displayName: "Delta", execution: "data" },
    { "d.txt": "1" },
  );
  initRepo(repoMulti);
  const multiUrl = pathToFileURL(repoMulti).href;
  const deltaKey = "legacy.delta";
  writeInstalledRecords([
    ...readInstalledRecords(),
    {
      key: deltaKey,
      id: "delta",
      publisher: "legacy",
      sourceKind: "git",
      sourceIdentity: `${multiUrl}#plugins/delta`,
      installedAt: Date.now(),
      approvedFingerprint: null,
      approvedSnapshot: null,
    },
  ]);
  // Place an installed copy so currentVersion resolves.
  mkdirSync(path.join(getPluginAppsRoot(), deltaKey), { recursive: true });
  writeFileSync(path.join(getPluginAppsRoot(), deltaKey, "mcode-plugin.json"), JSON.stringify({
    id: "delta",
    version: "1.0.0",
    displayName: "Delta",
    execution: "data",
  }));
  const chkD1 = await checkPluginAppUpdates({ force: true, appVersion: APP_VERSION });
  const deltaChk1 = chkD1.results.find((r) => r.key === deltaKey);
  ok(deltaChk1 && !deltaChk1.error, `legacy subpath record checked (${deltaChk1?.error ?? ""})`);
  eq(deltaChk1?.hasUpdate, false, "legacy subpath: same version → no update");
  writePlugin(
    path.join(repoMulti, "plugins", "delta"),
    { id: "delta", version: "1.2.0", displayName: "Delta", execution: "data" },
    { "d.txt": "2" },
  );
  commitAll(repoMulti, "delta 1.2.0");
  const chkD2 = await checkPluginAppUpdates({ force: true, appVersion: APP_VERSION });
  const deltaChk2 = chkD2.results.find((r) => r.key === deltaKey);
  eq(deltaChk2?.hasUpdate, true, "legacy subpath: version bump → hasUpdate");
  eq(deltaChk2?.latestVersion, "1.2.0", "legacy subpath: latestVersion resolved from the subdir manifest");

  /* ───────────────────────── [7] cache + filters ───────────────────────── */
  console.log("\n[7] cache keyed on record signature; local installs skipped");
  const c1 = await checkPluginAppUpdates({ force: true, appVersion: APP_VERSION });
  const c2 = await checkPluginAppUpdates({ appVersion: APP_VERSION });
  eq(c2.checkedAt, c1.checkedAt, "second check within TTL returns the cached result");
  // Rewriting any install record changes the signature → cache miss.
  writeInstalledRecords(readInstalledRecords().map((r) => ({ ...r })));
  const c3 = await checkPluginAppUpdates({ appVersion: APP_VERSION });
  ok(c3.checkedAt >= c1.checkedAt, "sanity: monotonic checkedAt");
  // installedAt unchanged → same signature → still cached (signature is key+installedAt).
  eq(c3.checkedAt, c1.checkedAt, "same key+installedAt signature → still cached");
  // A real change (new install) invalidates.
  const srcEps = path.join(scratch, "src-eps");
  writePlugin(srcEps, { id: "eps", version: "1.0.0", displayName: "Eps", execution: "data" });
  await installPluginAppFromLocal(srcEps, { appVersion: APP_VERSION });
  const c4 = await checkPluginAppUpdates({ appVersion: APP_VERSION });
  ok(c4.checkedAt > c1.checkedAt, "install record added → cache invalidated");
  ok(
    !c4.results.some((r) => r.key === "local.eps" || r.key === alphaKey),
    "local installs never appear in update results",
  );
  // Marketplace record without a URL → skipped, not an error.
  writeInstalledRecords([
    ...readInstalledRecords(),
    {
      key: "legacy.zeta",
      id: "zeta",
      publisher: "legacy",
      sourceKind: "marketplace",
      sourceIdentity: "legacy/zeta",
      installedAt: Date.now(),
      approvedFingerprint: null,
      approvedSnapshot: null,
    },
  ]);
  const c5 = await checkPluginAppUpdates({ force: true, appVersion: APP_VERSION });
  const zeta = c5.results.find((r) => r.key === "legacy.zeta");
  eq(zeta?.skipped, true, "marketplace record without URL → skipped");
  eq(zeta?.hasUpdate, false, "skipped record is not flagged");
  // A record whose source repo vanished → per-plugin error, overall ok=false.
  rmSync(repoGamma, { recursive: true, force: true });
  const c6 = await checkPluginAppUpdates({ force: true, appVersion: APP_VERSION });
  const gammaErr = c6.results.find((r) => r.key === gammaKey);
  ok(gammaErr?.error, "vanished repo → per-plugin error");
  eq(c6.ok, false, "any per-plugin error → overall ok false");
  ok(
    c6.results.every((r) => r.key !== gammaKey || r.error),
    "errors are isolated to the failing plugin",
  );

  /* ───────────────────────── [8] monorepo tree SHA & inFlightCheck isolation ───────────────────────── */
  console.log("\n[8] monorepo subpath tree SHA & legacy subpath fallback & signature-isolated inFlightCheck");
  const repoMono = path.join(scratch, "repo-mono");
  writePlugin(
    path.join(repoMono, "plug-a"),
    { id: "plug-a", version: "1.0.0", displayName: "Plug A", execution: "data" },
    { "a.txt": "a1" },
  );
  writePlugin(
    path.join(repoMono, "plug-b"),
    { id: "plug-b", version: "1.0.0", displayName: "Plug B", execution: "data" },
    { "b.txt": "b1" },
  );
  initRepo(repoMono);
  const monoUrl = pathToFileURL(repoMono).href;
  const monoHead0 = git(repoMono, "rev-parse", "HEAD").toLowerCase();
  const monoTreeA0 = git(repoMono, "rev-parse", "HEAD:plug-a").toLowerCase();
  const monoTreeB0 = git(repoMono, "rev-parse", "HEAD:plug-b").toLowerCase();

  for (const [key, id, sub, tree] of [
    ["mono.plug-a", "plug-a", "plug-a", monoTreeA0],
    ["mono.plug-b", "plug-b", "plug-b", monoTreeB0],
  ] as const) {
    mkdirSync(path.join(getPluginAppsRoot(), key), { recursive: true });
    writeFileSync(
      path.join(getPluginAppsRoot(), key, "mcode-plugin.json"),
      JSON.stringify({ id, version: "1.0.0", displayName: id, execution: "data" }),
    );
    writeInstalledRecords([
      ...readInstalledRecords(),
      {
        key,
        id,
        publisher: "mono",
        sourceKind: "git",
        sourceIdentity: `${monoUrl}#${sub}`,
        installedAt: Date.now(),
        installedCommit: monoHead0,
        installedTreeSha: tree,
        sourceUrl: monoUrl,
        sourceSubpath: sub,
        approvedFingerprint: null,
        approvedSnapshot: null,
      },
    ]);
  }

  // Commit changes ONLY plug-b (without version bump):
  // plug-a MUST stay up to date; plug-b MUST report an update.
  writeFileSync(path.join(repoMono, "plug-b", "b.txt"), "b2");
  const monoHead1 = commitAll(repoMono, "update only plug-b");
  const chkM1 = await checkPluginAppUpdates({ force: true, appVersion: APP_VERSION });
  const monoA1 = chkM1.results.find((r) => r.key === "mono.plug-a");
  const monoB1 = chkM1.results.find((r) => r.key === "mono.plug-b");
  eq(monoA1?.hasUpdate, false, "monorepo sibling commit → unchanged plug-a hasUpdate false");
  eq(monoA1?.latestCommit, monoHead1, "plug-a saw new repo HEAD");
  eq(monoB1?.hasUpdate, true, "monorepo subpath commit (no version bump) → plug-b hasUpdate true");

  // Legacy monorepo record (has installedCommit, NO installedTreeSha):
  // same version → hasUpdate false (no false positive from sibling commits).
  writeInstalledRecords(
    readInstalledRecords().map((r) =>
      r.key === "mono.plug-a" ? { ...r, installedTreeSha: undefined } : r,
    ),
  );
  const chkM2 = await checkPluginAppUpdates({ force: true, appVersion: APP_VERSION });
  eq(
    chkM2.results.find((r) => r.key === "mono.plug-a")?.hasUpdate,
    false,
    "legacy monorepo record without treeSha: same version → hasUpdate false",
  );

  // Version bump in plug-a flips legacy monorepo record to hasUpdate true.
  writePlugin(
    path.join(repoMono, "plug-a"),
    { id: "plug-a", version: "1.1.0", displayName: "Plug A", execution: "data" },
    { "a.txt": "a2" },
  );
  commitAll(repoMono, "bump plug-a 1.1.0");
  const chkM3 = await checkPluginAppUpdates({ force: true, appVersion: APP_VERSION });
  eq(
    chkM3.results.find((r) => r.key === "mono.plug-a")?.hasUpdate,
    true,
    "legacy monorepo record without treeSha: version bump → hasUpdate true",
  );

  // inFlightCheck isolation: mutate records while a check is in flight;
  // the concurrent check with the new signature must NOT reuse the stale promise.
  const monoHead2 = git(repoMono, "rev-parse", "HEAD").toLowerCase();
  const monoTreeB2 = git(repoMono, "rev-parse", "HEAD:plug-b").toLowerCase();
  const slowOld = checkPluginAppUpdates({ force: true, appVersion: APP_VERSION });
  writeInstalledRecords(
    readInstalledRecords().map((r) =>
      r.key === "mono.plug-b"
        ? { ...r, installedAt: Date.now() + 1000, installedCommit: monoHead2, installedTreeSha: monoTreeB2 }
        : r,
    ),
  );
  const freshNew = checkPluginAppUpdates({ force: false, appVersion: APP_VERSION });
  const [resOld, resNew] = await Promise.all([slowOld, freshNew]);
  eq(resOld.results.find((r) => r.key === "mono.plug-b")?.hasUpdate, true, "pre-update in-flight sees old state");
  eq(resNew.results.find((r) => r.key === "mono.plug-b")?.hasUpdate, false, "post-update check did not reuse stale in-flight promise");

  rmSync(scratch, { recursive: true, force: true });
  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
