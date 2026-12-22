import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import {
  canSelfReplaceApp,
  checkMacUpdate,
  compareSemver,
  downloadAndStageMacUpdate,
  getStagedMetaPath,
  isAdhocSignedBundle,
  isNewerVersion,
  parseLatestMacYml,
  pickMacZipEntry,
  readStagedMacUpdate,
  resolveAssetDownloadUrl,
  resolveRunningAppBundle,
  spawnMacReplaceScript,
  type FetchLike,
} from "@main/macSelfUpdater.js";

let passed = 0;
function test(name: string, fn: () => void): void {
  fn();
  passed += 1;
  console.log(`  ok  ${name}`);
}

async function testAsync(name: string, fn: () => Promise<void>): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  ok  ${name}`);
}

function makeFakeBundle(bundleDir: string, version: string, marker: string): void {
  const macosDir = join(bundleDir, "Contents", "MacOS");
  const resourcesDir = join(bundleDir, "Contents", "Resources");
  const linkTargetDir = join(resourcesDir, "shared");
  mkdirSync(macosDir, { recursive: true });
  mkdirSync(linkTargetDir, { recursive: true });

  writeFileSync(
    join(bundleDir, "Contents", "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleExecutable</key><string>Mcode</string>
  <key>CFBundleIdentifier</key><string>com.huangbh.mcode.smoke</string>
  <key>CFBundleShortVersionString</key><string>${version}</string>
  <key>CFBundleVersion</key><string>${version}</string>
</dict></plist>
`,
    "utf8",
  );
  const binPath = join(macosDir, "Mcode");
  writeFileSync(binPath, `#!/bin/sh\necho "${marker}"\n`, "utf8");
  chmodSync(binPath, 0o755);
  writeFileSync(join(resourcesDir, "marker.txt"), marker, "utf8");
  writeFileSync(join(linkTargetDir, "data.txt"), `v-${version}`, "utf8");
  symlinkSync("shared", join(resourcesDir, "current"));

  execFileSync("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", bundleDir], {
    stdio: ["ignore", "ignore", "pipe"],
  });
}

function makeStreamResponse(buffer: Buffer, status = 200): Response {
  const stream = Readable.toWeb(Readable.from([buffer])) as ReadableStream<Uint8Array>;
  return new Response(stream, {
    status,
    headers: { "content-length": String(buffer.byteLength) },
  });
}

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

async function main(): Promise<void> {
  console.log("[mac-self-updater-smoke] starting");

  const sampleYml = `version: 0.2.0
files:
  - url: Mcode-0.2.0-mac.zip
    sha512: AAA=
    size: 100
  - url: Mcode-0.2.0-arm64-mac.zip
    sha512: BBB=
    size: 200
  - url: Mcode-0.2.0-arm64.dmg
    sha512: CCC=
    size: 300
path: Mcode-0.2.0-mac.zip
sha512: AAA=
releaseDate: '2026-12-20T07:00:00.000Z'
`;

  test("parseLatestMacYml parses merged multi-arch manifest", () => {
    const parsed = parseLatestMacYml(sampleYml);
    assert.equal(parsed.version, "0.2.0");
    assert.equal(parsed.files.length, 3);
    assert.equal(parsed.files[1].url, "Mcode-0.2.0-arm64-mac.zip");
    assert.equal(parsed.files[1].sha512, "BBB=");
    assert.equal(parsed.files[1].size, 200);
    assert.equal(parsed.releaseDate, "2026-12-20T07:00:00.000Z");
  });

  test("compareSemver and isNewerVersion handle v prefix and prerelease", () => {
    assert.equal(compareSemver("0.2.0", "0.1.54") > 0, true);
    assert.equal(compareSemver("v0.2.0", "0.2.0"), 0);
    assert.equal(isNewerVersion("0.2.0-beta.1", "0.2.0"), false);
    assert.equal(isNewerVersion("0.2.0", "0.2.0-beta.1"), true);
    assert.equal(isNewerVersion("0.2.0-beta.10", "0.2.0-beta.2"), true);
    assert.equal(isNewerVersion("0.1.53", "0.1.54"), false);
  });

  test("pickMacZipEntry selects matching arch zip and ignores dmg", () => {
    const parsed = parseLatestMacYml(sampleYml);
    assert.equal(pickMacZipEntry(parsed, "arm64")?.url, "Mcode-0.2.0-arm64-mac.zip");
    assert.equal(pickMacZipEntry(parsed, "x64")?.url, "Mcode-0.2.0-mac.zip");
  });

  test("resolveAssetDownloadUrl builds valid URL and rejects unsafe inputs", () => {
    assert.equal(
      resolveAssetDownloadUrl("0.2.0", "Mcode-0.2.0-arm64-mac.zip"),
      "https://github.com/huangbh2020/mcode/releases/download/v0.2.0/Mcode-0.2.0-arm64-mac.zip",
    );
    assert.throws(() => resolveAssetDownloadUrl("0.2.0", "../evil.zip"));
    assert.throws(() => resolveAssetDownloadUrl("0.2.0", "http://example.com/a.zip"));
    assert.throws(() => resolveAssetDownloadUrl("0.2.0", "https://evil.example/a.zip"));
    assert.throws(() => resolveAssetDownloadUrl("0.2.0;rm -rf /", "Mcode.zip"));
  });

  test("resolveRunningAppBundle extracts outer .app from execPath and asar path", () => {
    assert.equal(
      resolveRunningAppBundle("/Applications/Mcode.app/Contents/MacOS/Mcode", ""),
      "/Applications/Mcode.app",
    );
    assert.equal(
      resolveRunningAppBundle("", "/Applications/Mcode.app/Contents/Resources/app.asar"),
      "/Applications/Mcode.app",
    );
    assert.equal(resolveRunningAppBundle("/usr/local/bin/node", "/tmp/dev"), null);
  });

  const root = mkdtempSync(join(tmpdir(), "mcode-mac-updater-test-"));
  try {
    const installDir = join(root, "My Applications");
    const userDataDir = join(root, "User Data");
    const buildDir = join(root, "build");
    mkdirSync(installDir, { recursive: true });
    mkdirSync(userDataDir, { recursive: true });
    mkdirSync(buildDir, { recursive: true });

    const oldApp = join(installDir, "Mcode.app");
    const newBuildApp = join(buildDir, "Mcode.app");
    makeFakeBundle(oldApp, "0.1.54", "old");
    makeFakeBundle(newBuildApp, "0.2.0", "new");

    test("isAdhocSignedBundle detects ad-hoc signature from codesign stderr", () => {
      assert.equal(isAdhocSignedBundle(oldApp), true);
      // System-signed Apple app should report non-ad-hoc (has a real signature/TeamIdentifier or platform cert).
      // Non-existent path conservatively returns true.
      assert.equal(isAdhocSignedBundle(join(root, "Missing.app")), true);
    });

    test("canSelfReplaceApp checks writable vs read-only locations", () => {
      assert.equal(canSelfReplaceApp(oldApp).supported, true);
      assert.equal(canSelfReplaceApp("/Volumes/Mcode/Mcode.app").supported, false);
      assert.equal(
        canSelfReplaceApp("/private/var/folders/xx/AppTranslocation/ABC/d/Mcode.app").supported,
        false,
      );
      assert.equal(canSelfReplaceApp(join(root, "Missing.app")).supported, false);

      const roDir = join(root, "readonly-apps");
      const roApp = join(roDir, "Mcode.app");
      mkdirSync(roApp, { recursive: true });
      chmodSync(roDir, 0o555);
      try {
        assert.equal(canSelfReplaceApp(roApp).supported, false);
      } finally {
        chmodSync(roDir, 0o755);
      }
    });

    const zipPath = join(buildDir, "Mcode-0.2.0-arm64-mac.zip");
    execFileSync("/usr/bin/ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", newBuildApp, zipPath], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    const zipBuffer = readFileSync(zipPath);
    const validSha512 = createHash("sha512").update(zipBuffer).digest("base64");

    const manifestWithRealZip = `version: 0.2.0
files:
  - url: Mcode-0.2.0-arm64-mac.zip
    sha512: ${validSha512}
    size: ${zipBuffer.byteLength}
path: Mcode-0.2.0-arm64-mac.zip
sha512: ${validSha512}
releaseDate: '2026-12-20T07:00:00.000Z'
`;

    await testAsync("checkMacUpdate discovers newer version and returns null when current", async () => {
      const fetchStub: FetchLike = async () => new Response(manifestWithRealZip, { status: 200 });
      const found = await checkMacUpdate({
        currentVersion: "0.1.54",
        arch: "arm64",
        fetchImpl: fetchStub,
      });
      assert.ok(found);
      assert.equal(found.version, "0.2.0");
      assert.equal(found.entry.sha512, validSha512);

      const upToDate = await checkMacUpdate({
        currentVersion: "0.2.0",
        arch: "arm64",
        fetchImpl: fetchStub,
      });
      assert.equal(upToDate, null);
    });

    await testAsync("downloadAndStageMacUpdate rejects bad sha512 and cleans up", async () => {
      await assert.rejects(
        () =>
          downloadAndStageMacUpdate({
            update: {
              version: "0.2.0",
              entry: {
                url: "Mcode-0.2.0-arm64-mac.zip",
                sha512: "BADSHA==",
                size: zipBuffer.byteLength,
              },
              downloadUrl: "https://github.com/huangbh2020/mcode/releases/download/v0.2.0/Mcode-0.2.0-arm64-mac.zip",
            },
            targetAppPath: oldApp,
            userDataDir,
            currentVersion: "0.1.54",
            fetchImpl: async () => makeStreamResponse(zipBuffer),
          }),
        /SHA-512 checksum mismatch/,
      );
      assert.equal(readStagedMacUpdate(userDataDir), null);
    });

    await testAsync("downloadAndStageMacUpdate downloads, verifies signature, and stages", async () => {
      let sawProgress = false;
      const staged = await downloadAndStageMacUpdate({
        update: {
          version: "0.2.0",
          entry: {
            url: "Mcode-0.2.0-arm64-mac.zip",
            sha512: validSha512,
            size: zipBuffer.byteLength,
          },
          downloadUrl: "https://github.com/huangbh2020/mcode/releases/download/v0.2.0/Mcode-0.2.0-arm64-mac.zip",
        },
        targetAppPath: oldApp,
        userDataDir,
        currentVersion: "0.1.54",
        fetchImpl: async () => makeStreamResponse(zipBuffer),
        onProgress: (p) => {
          if (p.transferred > 0) sawProgress = true;
        },
      });
      assert.equal(sawProgress, true);
      assert.equal(staged.version, "0.2.0");
      assert.equal(existsSync(staged.stagedAppPath), true);
      assert.equal(readFileSync(join(staged.stagedAppPath, "Contents", "Resources", "marker.txt"), "utf8"), "new");
      assert.equal(
        readlinkSync(join(staged.stagedAppPath, "Contents", "Resources", "current")),
        "shared",
      );
      assert.deepEqual(readStagedMacUpdate(userDataDir), staged);
    });

    await testAsync("spawnMacReplaceScript swaps app in place after PID exit (path with spaces)", async () => {
      const staged = readStagedMacUpdate(userDataDir);
      assert.ok(staged);
      const logFile = join(userDataDir, "logs", "mac-updater.log");

      // Spawn a dummy "running app" process that exits after 600ms.
      const dummy = spawn("/bin/sh", ["-c", "sleep 0.6"], { stdio: "ignore" });
      assert.ok(dummy.pid);

      spawnMacReplaceScript({
        staged,
        userDataDir,
        logFile,
        pidToWait: dummy.pid,
        skipRelaunch: true,
      });

      const deadline = Date.now() + 10_000;
      let swapped = false;
      while (Date.now() < deadline) {
        const markerPath = join(oldApp, "Contents", "Resources", "marker.txt");
        if (existsSync(markerPath) && readFileSync(markerPath, "utf8") === "new") {
          if (!existsSync(getStagedMetaPath(userDataDir))) {
            swapped = true;
            break;
          }
        }
        await sleep(150);
      }

      assert.equal(swapped, true, `expected swap to complete; log:\n${existsSync(logFile) ? readFileSync(logFile, "utf8") : "(no log)"}`);
      assert.equal(
        readlinkSync(join(oldApp, "Contents", "Resources", "current")),
        "shared",
      );
      execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", oldApp], {
        stdio: ["ignore", "ignore", "pipe"],
      });
      const leftovers = readdirSync(installDir).filter((n) => n.startsWith(".Mcode-update-"));
      assert.deepEqual(leftovers, []);
      assert.equal(existsSync(staged.workDir), false);
      const logText = readFileSync(logFile, "utf8");
      assert.match(logText, /swap succeeded/);
      assert.match(logText, /done /);
    });

    console.log(`[mac-self-updater-smoke] ${passed} assertions passed`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
