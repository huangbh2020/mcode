import assert from "node:assert/strict";
import type { Project } from "@contracts/session";
import {
  BOT_HOME_BUCKET_PREFIX,
  WORKTREE_BUCKET_PREFIX,
  buildBotFileWorkspaceOptions,
  buildBotHomeBucketKey,
  buildWorktreeBucketKey,
  findWorkspaceOptionForPath,
  getAuthorizedBotProjects,
  isEphemeralWorkspaceBucketKey,
  resolveSelectedBotWorkspace,
} from "../../apps/desktop/src/renderer/lib/botFileWorkspaces.js";

const projects: Project[] = [
  { id: "p-main", name: "Mcode", path: "D:\\repos\\mcode", archived: false, sortOrder: 0, createdAt: 1, updatedAt: 1 },
  { id: "p-docs", name: "docs-site", path: "D:\\repos\\docs-site", archived: false, sortOrder: 1, createdAt: 1, updatedAt: 1 },
  { id: "p-other", name: "other", path: "D:\\repos\\other", archived: false, sortOrder: 2, createdAt: 1, updatedAt: 1 },
  { id: "p-arch", name: "archived", path: "D:\\repos\\archived", archived: true, sortOrder: 3, createdAt: 1, updatedAt: 1 },
];

// 1. Authorized project filtering by scope + default pinning + archived exclusion
{
  const bound = getAuthorizedBotProjects(
    { projectScope: "bound", defaultProjectId: "p-main", allowedProjectIds: ["p-docs"] },
    projects,
  );
  assert.deepEqual(bound.map((p) => p.id), ["p-main"]);

  const selected = getAuthorizedBotProjects(
    { projectScope: "selected", defaultProjectId: "p-docs", allowedProjectIds: ["p-main", "p-arch"] },
    projects,
  );
  assert.deepEqual(selected.map((p) => p.id), ["p-docs", "p-main"]);

  const all = getAuthorizedBotProjects(
    { projectScope: "all", defaultProjectId: "p-other", allowedProjectIds: [] },
    projects,
  );
  assert.deepEqual(all.map((p) => p.id), ["p-other", "p-docs", "p-main"]);

  const none = getAuthorizedBotProjects(
    { projectScope: "bound", defaultProjectId: null, allowedProjectIds: [] },
    projects,
  );
  assert.deepEqual(none, []);
}

// 2. Bucket key helpers
{
  const homeKey = buildBotHomeBucketKey("bot-1");
  assert.equal(homeKey, `${BOT_HOME_BUCKET_PREFIX}bot-1`);
  assert.equal(isEphemeralWorkspaceBucketKey(homeKey), true);

  const wtKeyA = buildWorktreeBucketKey("D:\\repos\\mcode\\master-8\\", true);
  const wtKeyB = buildWorktreeBucketKey("d:/repos/mcode/master-8", true);
  assert.equal(wtKeyA, wtKeyB);
  assert.equal(wtKeyA.startsWith(WORKTREE_BUCKET_PREFIX), true);
  assert.equal(isEphemeralWorkspaceBucketKey(wtKeyA), true);
  assert.equal(isEphemeralWorkspaceBucketKey("p-main"), false);
}

// 3. Option building (group order, worktree dedup, cached status badges)
const options = buildBotFileWorkspaceOptions({
  bot: {
    id: "bot-dev",
    slug: "mcode-dev",
    name: "Mcode开发",
    projectScope: "selected",
    defaultProjectId: "p-main",
    allowedProjectIds: ["p-docs"],
  },
  botHomePath: "C:\\Users\\me\\.mcode\\bots\\mcode-dev",
  projects,
  workerSessions: [
    { projectId: "p-main", envMode: "worktree", worktreePath: "D:\\repos\\mcode\\master-8" },
    { projectId: "p-main", envMode: "worktree", worktreePath: "d:/repos/mcode/master-8/" }, // dup
    { projectId: "p-main", envMode: "worktree", worktreePath: "D:\\repos\\wt-missing" },
    { projectId: "p-main", envMode: "local", worktreePath: null }, // ignored
  ],
  worktreeInfoByRepo: {
    "D:\\repos\\mcode": {
      worktrees: [
        {
          path: "D:\\repos\\mcode\\master-8",
          branch: "bot/file-view",
          head: "abc",
          isMain: false,
          dirty: true,
          merged: false,
          missing: false,
          sessionCount: 1,
        },
        {
          path: "D:\\repos\\wt-missing",
          branch: "bot/gone",
          head: "def",
          isMain: false,
          dirty: false,
          merged: false,
          missing: true,
          sessionCount: 1,
        },
      ],
    },
  },
  caseInsensitive: true,
});

assert.deepEqual(options.map((o) => [o.group, o.name]), [
  ["default", "Mcode"],
  ["authorized", "docs-site"],
  ["worktree", "master-8"],
  ["worktree", "wt-missing"],
  ["bot-home", "mcode-dev"],
]);
assert.equal(options[0]!.bucketKey, "p-main"); // reuses project bucket
assert.equal(options[2]!.branch, "bot/file-view");
assert.equal(options[2]!.worktreeStatus, "dirty");
assert.equal(options[3]!.worktreeStatus, "missing");

// 4. Default selection & stale-selection fallback
{
  assert.equal(resolveSelectedBotWorkspace(options, null)?.id, "p-main");
  assert.equal(resolveSelectedBotWorkspace(options, "p-docs")?.id, "p-docs");
  assert.equal(resolveSelectedBotWorkspace(options, "p-removed")?.id, "p-main");

  const homeOnly = buildBotFileWorkspaceOptions({
    bot: { id: "b2", slug: "helper", name: "小助理", projectScope: "bound", defaultProjectId: null, allowedProjectIds: [] },
    botHomePath: "C:\\Users\\me\\.mcode\\bots\\helper",
    projects,
    workerSessions: [],
    worktreeInfoByRepo: {},
    caseInsensitive: true,
  });
  assert.equal(resolveSelectedBotWorkspace(homeOnly, null)?.kind, "bot-home");
  assert.equal(resolveSelectedBotWorkspace(homeOnly, "p-main")?.kind, "bot-home");
}

// 5. Path ownership matching (preferredId vs longest root for nested worktree)
{
  // File in Bot home matches Bot home even when default project is preferred
  const hitHome = findWorkspaceOptionForPath(
    options,
    "c:/users/me/.mcode/bots/mcode-dev/MEMORY.md",
    "p-main",
    true,
  );
  assert.equal(hitHome?.kind, "bot-home");

  // File in nested worktree matches worktree over parent repo when preferred is docs-site
  const hitWt = findWorkspaceOptionForPath(
    options,
    "D:\\repos\\mcode\\master-8\\apps\\desktop\\src\\index.ts",
    "p-docs",
    true,
  );
  assert.equal(hitWt?.name, "master-8");

  // File directly in parent repo matches default project
  const hitRepo = findWorkspaceOptionForPath(
    options,
    "D:\\repos\\mcode\\packages\\contracts\\src\\bot.ts",
    "p-docs",
    true,
  );
  assert.equal(hitRepo?.id, "p-main");

  // Unrelated path returns null
  assert.equal(
    findWorkspaceOptionForPath(options, "D:\\outside\\secret.txt", "p-main", true),
    null,
  );

  // Prefix boundary guard ("mcode-extra" must NOT match "mcode")
  assert.equal(
    findWorkspaceOptionForPath(options, "D:\\repos\\mcode-extra\\a.ts", null, true),
    null,
  );
}

// 6. Git workspace filtering (exclude bot-home) & Worker worktree targeting
{
  const gitOptions = options.filter((o) => o.kind !== "bot-home");
  assert.equal(gitOptions.some((o) => o.kind === "bot-home"), false);
  // If Files is currently on bot-home, Git falls back to default bound project
  const botHomeKey = buildBotHomeBucketKey("bot-dev");
  assert.equal(resolveSelectedBotWorkspace(gitOptions, botHomeKey)?.id, "p-main");
  // When targeting a Worker worktree directly, resolves to that worktree option
  const workerWtKey = buildWorktreeBucketKey("D:\\repos\\mcode\\master-8", true);
  assert.equal(resolveSelectedBotWorkspace(gitOptions, workerWtKey)?.name, "master-8");
  // Bot with no bound/authorized projects and no worktrees yields empty git options
  const homeOnly = buildBotFileWorkspaceOptions({
    bot: { id: "b3", slug: "solo", name: "Solo", projectScope: "bound", defaultProjectId: null, allowedProjectIds: [] },
    botHomePath: "C:\\Users\\me\\.mcode\\bots\\solo",
    projects,
    workerSessions: [],
    worktreeInfoByRepo: {},
    caseInsensitive: true,
  });
  const soloGitOptions = homeOnly.filter((o) => o.kind !== "bot-home");
  assert.equal(soloGitOptions.length, 0);
  assert.equal(resolveSelectedBotWorkspace(soloGitOptions, null), null);
}

console.log("bot-file-workspaces-smoke: ALL ASSERTIONS PASSED");
