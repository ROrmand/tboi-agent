import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";
import {
  classifyPackageSyncImpact,
  detectIsaacProcesses,
  detectRepentogonLauncher,
  getReloadGuidance,
  launchRepentogonLauncher,
  parseTasklistCsv,
  resolveSessionPaths,
  syncWorkbenchPackage,
} from "./isaac-session.mjs";
import { PACKAGE_FILES, writeItemPackage } from "./item-package.mjs";

async function makeTestIconBuffer(rgba = { r: 220, g: 90, b: 30, alpha: 1 }) {
  return sharp({
    create: {
      width: 32,
      height: 32,
      channels: 4,
      background: rgba,
    },
  })
    .png({ compressionLevel: 9 })
    .toBuffer();
}

function makeTestSpec(overrides = {}) {
  return {
    schemaVersion: 1,
    itemId: "session_charm",
    name: "Session Charm",
    description: "Warmth for reload tests",
    quality: 2,
    itemType: "passive",
    tags: ["damage", "test"],
    hasCustomTears: false,
    callbacksNeeded: ["MC_EVALUATE_CACHE"],
    requiredApis: ["EntityPlayer:AddCacheFlags", "CacheFlag.CACHE_DAMAGE"],
    cacheFlags: ["damage"],
    gameplaySummary: "Grants +0.5 damage while held.",
    testScenario: {
      setup: "Start Save File 2 as Isaac.",
      action: "Give Session Charm via debug console.",
      expected: "Damage increases by +0.5.",
      continueCheck: "Continue keeps +0.5 damage.",
    },
    ...overrides,
  };
}

function makeTestXml(spec) {
  return `<passive id="${spec.itemId}" name="${spec.name}" description="${spec.description}" quality="${spec.quality}" cache="damage" gfx="custom/${spec.itemId}.png" />\n`;
}

function makeTestLua(damageBonus = 0.5) {
  return [
    "local item = {",
    '  id = "session_charm",',
    `  damageBonus = ${damageBonus},`,
    "}",
    "",
    "function item.onEvaluateCache(player, cacheFlag)",
    "  if cacheFlag == CacheFlag.CACHE_DAMAGE then",
    "    player.Damage = player.Damage + item.damageBonus",
    "  end",
    "end",
    "",
    "return item",
    "",
  ].join("\n");
}

async function createSamplePackage(pkgDir, { specOverrides = {}, lua = makeTestLua(0.5), iconRgba } = {}) {
  const spec = makeTestSpec(specOverrides);
  const xml = makeTestXml(spec);
  const iconBuffer = await makeTestIconBuffer(iconRgba);
  await writeItemPackage(pkgDir, { spec, xml, lua, iconBuffer });
  return { spec, xml, lua, iconBuffer };
}

async function pathExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

test("detectIsaacProcesses distinguishes isaac-ng.exe, REPENTOGONLauncher.exe, probe, and errors", async () => {
  const closed = await detectIsaacProcesses({
    platform: "win32",
    exec: async () => ({
      stdout: '"explorer.exe","1000","Console","1","50,000 K"\r\n',
    }),
  });
  assert.equal(closed.state, "closed");
  assert.equal(closed.isaacRunning, false);
  assert.equal(closed.launcherRunning, false);
  assert.deepEqual(closed.pids, []);

  const launcherOnly = await detectIsaacProcesses({
    platform: "win32",
    exec: async () => ({
      stdout: '"REPENTOGONLauncher.exe","5510","Console","1","45,120 K"\r\n',
    }),
  });
  assert.equal(launcherOnly.state, "closed");
  assert.equal(launcherOnly.isaacRunning, false);
  assert.equal(launcherOnly.launcherRunning, true);
  assert.deepEqual(launcherOnly.launcherPids, [5510]);
  assert.deepEqual(launcherOnly.isaacPids, []);

  const bothRunning = await detectIsaacProcesses({
    platform: "win32",
    exec: async () => ({
      stdout: [
        '"isaac-ng.exe","8844","Console","1","612,000 K"',
        '"REPENTOGONLauncher.exe","5510","Console","1","45,120 K"',
      ].join("\r\n"),
    }),
  });
  assert.equal(bothRunning.state, "running");
  assert.equal(bothRunning.isaacRunning, true);
  assert.equal(bothRunning.launcherRunning, true);
  assert.deepEqual(bothRunning.isaacPids, [8844]);
  assert.deepEqual(bothRunning.launcherPids, [5510]);
  assert.deepEqual(bothRunning.pids, [8844, 5510]);

  const viaProbe = await detectIsaacProcesses({
    probe: async () => ({ isaacRunning: true, launcherRunning: false, isaacPids: [999] }),
  });
  assert.equal(viaProbe.state, "running");
  assert.equal(viaProbe.isaacRunning, true);
  assert.deepEqual(viaProbe.isaacPids, [999]);

  const execFailed = await detectIsaacProcesses({
    platform: "win32",
    exec: async () => {
      throw new Error("tasklist boom");
    },
  });
  assert.equal(execFailed.state, "error");
  assert.match(execFailed.message, /tasklist boom/);

  const parsed = parseTasklistCsv('"ISAAC-NG.EXE","321"\r\n');
  assert.equal(parsed.isaacRunning, true);
  assert.deepEqual(parsed.isaacPids, [321]);
});

test("detectRepentogonLauncher checks explicit path, USERPROFILE, LOCALAPPDATA, repentogon/game dirs, and reports missing prerequisite", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tboi-launcher-detect-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const fakeUserProfile = path.join(dir, "user");
  const fakeLocalAppData = path.join(dir, "localappdata");
  const fakeGameDir = path.join(dir, "game");
  const fakeRepentogonDir = path.join(fakeGameDir, "Repentogon");
  const explicitLauncher = path.join(dir, "custom", "REPENTOGONLauncher.exe");
  const userProfileLauncher = path.join(
    fakeUserProfile,
    "REPENTOGONLauncher",
    "REPENTOGONLauncher.exe",
  );

  // 1. Missing prerequisite reports clear message and does not create files
  const missing = await detectRepentogonLauncher({
    env: {
      USERPROFILE: fakeUserProfile,
      LOCALAPPDATA: fakeLocalAppData,
    },
    repentogonDir: fakeRepentogonDir,
    gameDir: fakeGameDir,
  });
  assert.equal(missing.found, false);
  assert.equal(missing.path, null);
  assert.match(missing.message, /Missing prerequisite/i);
  assert.match(missing.message, /REPENTOGONLauncher\.exe/);
  assert.ok(missing.searchedPaths.includes(path.resolve(userProfileLauncher)));
  assert.ok(
    missing.searchedPaths.includes(
      path.resolve(fakeLocalAppData, "REPENTOGONLauncher", "REPENTOGONLauncher.exe"),
    ),
  );
  assert.ok(
    missing.searchedPaths.includes(path.resolve(fakeRepentogonDir, "REPENTOGONLauncher.exe")),
  );
  assert.ok(missing.searchedPaths.includes(path.resolve(fakeGameDir, "REPENTOGONLauncher.exe")));

  // 2. Detects %USERPROFILE%\REPENTOGONLauncher\REPENTOGONLauncher.exe (Milestone 0 finding)
  await mkdir(path.dirname(userProfileLauncher), { recursive: true });
  await writeFile(userProfileLauncher, "stub", "utf8");

  const fromUserProfile = await detectRepentogonLauncher({
    env: {
      USERPROFILE: fakeUserProfile,
      LOCALAPPDATA: fakeLocalAppData,
    },
    repentogonDir: fakeRepentogonDir,
    gameDir: fakeGameDir,
  });
  assert.equal(fromUserProfile.found, true);
  assert.equal(fromUserProfile.path, path.resolve(userProfileLauncher));

  // 3. Explicit REPENTOGON_LAUNCHER_PATH takes precedence over USERPROFILE
  await mkdir(path.dirname(explicitLauncher), { recursive: true });
  await writeFile(explicitLauncher, "stub", "utf8");

  const fromEnvOverride = await detectRepentogonLauncher({
    env: {
      REPENTOGON_LAUNCHER_PATH: explicitLauncher,
      USERPROFILE: fakeUserProfile,
      LOCALAPPDATA: fakeLocalAppData,
    },
    repentogonDir: fakeRepentogonDir,
    gameDir: fakeGameDir,
  });
  assert.equal(fromEnvOverride.found, true);
  assert.equal(fromEnvOverride.path, path.resolve(explicitLauncher));

  // 4. Direct isaac-ng.exe override is rejected
  const directIsaac = path.join(fakeRepentogonDir, "isaac-ng.exe");
  await mkdir(fakeRepentogonDir, { recursive: true });
  await writeFile(directIsaac, "stub", "utf8");

  const rejectedDirect = await detectRepentogonLauncher({
    launcherPath: directIsaac,
    env: {},
  });
  assert.equal(rejectedDirect.found, false);
  assert.match(rejectedDirect.message, /Refusing to launch isaac-ng\.exe directly/i);
});

test("resolveSessionPaths reuses detectPaths safely and read-only", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tboi-session-paths-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const modDir = path.join(dir, "mods", "live_sprite_swap_demo");
  const logPath = path.join(dir, "log.txt");
  const launcherPath = path.join(dir, "user", "REPENTOGONLauncher", "REPENTOGONLauncher.exe");
  await mkdir(path.dirname(launcherPath), { recursive: true });
  await writeFile(logPath, "Isaac log\n", "utf8");
  await writeFile(launcherPath, "stub", "utf8");

  const resolved = await resolveSessionPaths({
    env: { USERPROFILE: path.join(dir, "user") },
    detectPaths: async () => ({
      game: dir,
      mod: modDir,
      repentogon: path.join(dir, "Repentogon"),
      log: logPath,
    }),
  });

  assert.equal(resolved.gameDir, path.resolve(dir));
  assert.equal(resolved.modDir, path.resolve(modDir));
  assert.equal(resolved.modFolderName, "live_sprite_swap_demo");
  assert.equal(resolved.logPath, path.resolve(logPath));
  assert.equal(resolved.logExists, true);
  assert.equal(resolved.launcher.found, true);
  assert.equal(resolved.launcher.path, path.resolve(launcherPath));
});

test("classifyPackageSyncImpact classifies new, identical, lua-only, xml-edited, and art-edited packages", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tboi-sync-impact-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const pkgDir = path.join(dir, "pkg");
  const modDir = path.join(dir, "mods", "live_sprite_swap_demo");
  await mkdir(modDir, { recursive: true });

  await createSamplePackage(pkgDir);

  // 1. Brand-new package -> restart-required
  const newClosed = await classifyPackageSyncImpact(pkgDir, modDir, { isaacRunning: false });
  assert.equal(newClosed.impact, "restart-required");
  assert.equal(newClosed.reloadAction, "restart");
  assert.equal(newClosed.canSyncNow, true);
  assert.equal(newClosed.modFolderName, "live_sprite_swap_demo");
  assert.equal(newClosed.reloadCommand, "luamod live_sprite_swap_demo");
  assert.ok(newClosed.changedFiles.length >= 4);
  assert.ok(newClosed.changedFiles.every((f) => f.reason === "added"));
  assert.match(newClosed.message, /Save File 2 or 3/i);

  const newOpen = await classifyPackageSyncImpact(pkgDir, modDir, { isaacRunning: true });
  assert.equal(newOpen.impact, "restart-required");
  assert.equal(newOpen.reloadAction, "restart");
  assert.equal(newOpen.canSyncNow, false);

  // Sync while closed to establish installed baseline
  const initialSync = await syncWorkbenchPackage(pkgDir, modDir, { isaacRunning: false });
  assert.equal(initialSync.ok, true);
  assert.equal(initialSync.status, "synced");

  // 2. Identical installed package -> none
  const identical = await classifyPackageSyncImpact(pkgDir, modDir, { isaacRunning: true });
  assert.equal(identical.impact, "none");
  assert.equal(identical.reloadAction, "none");
  assert.equal(identical.canSyncNow, true);
  assert.deepEqual(identical.changedFiles, []);

  // 3. Lua-only edit (with updated manifest) -> lua-only
  await createSamplePackage(pkgDir, { lua: makeTestLua(1.25) });

  const luaOpen = await classifyPackageSyncImpact(pkgDir, modDir, { isaacRunning: true });
  assert.equal(luaOpen.impact, "lua-only");
  assert.equal(luaOpen.reloadAction, "luamod");
  assert.equal(luaOpen.canSyncNow, true);
  assert.deepEqual(luaOpen.changedFiles, [
    {
      targetRelative: "custom_items/session_charm/item.lua",
      kind: "lua",
      reason: "modified",
    },
  ]);

  const luaClosed = await classifyPackageSyncImpact(pkgDir, modDir, { isaacRunning: false });
  assert.equal(luaClosed.impact, "lua-only");
  assert.equal(luaClosed.reloadAction, "launch");
  assert.equal(luaClosed.canSyncNow, true);

  // Sync lua-only while Isaac is open -> only Lua copied, then impact becomes none
  const luaSync = await syncWorkbenchPackage(pkgDir, modDir, { isaacRunning: true });
  assert.equal(luaSync.ok, true);
  assert.equal(luaSync.status, "synced-lua-only");
  assert.deepEqual(luaSync.copied, ["custom_items/session_charm/item.lua"]);
  assert.equal(luaSync.reloadCommand, "luamod live_sprite_swap_demo");
  const installedLua = await readFile(
    path.join(modDir, "custom_items", "session_charm", "item.lua"),
    "utf8",
  );
  assert.match(installedLua, /damageBonus = 1\.25/);

  const afterLuaSync = await classifyPackageSyncImpact(pkgDir, modDir, { isaacRunning: true });
  assert.equal(afterLuaSync.impact, "none");
  assert.equal(afterLuaSync.reloadAction, "none");

  // 4. XML edit -> restart-required (refused while Isaac open, allowed when closed)
  await createSamplePackage(pkgDir, {
    specOverrides: { quality: 3 },
    lua: makeTestLua(1.25),
  });

  const xmlOpen = await classifyPackageSyncImpact(pkgDir, modDir, { isaacRunning: true });
  assert.equal(xmlOpen.impact, "restart-required");
  assert.equal(xmlOpen.reloadAction, "restart");
  assert.equal(xmlOpen.canSyncNow, false);
  assert.ok(xmlOpen.changedFiles.some((f) => f.kind === "xml" && f.reason === "modified"));

  const refusedXmlSync = await syncWorkbenchPackage(pkgDir, modDir, { isaacRunning: true });
  assert.equal(refusedXmlSync.ok, false);
  assert.equal(refusedXmlSync.status, "restart-required");
  assert.equal(
    refusedXmlSync.message,
    "Close Isaac before syncing XML/art/new collectible changes, then sync and launch.",
  );
  // Verify installed XML was NOT mutated
  const installedXmlBefore = await readFile(
    path.join(modDir, "custom_items", "session_charm", "item.xml"),
    "utf8",
  );
  assert.match(installedXmlBefore, /quality="2"/);

  const allowedXmlSync = await syncWorkbenchPackage(pkgDir, modDir, { isaacRunning: false });
  assert.equal(allowedXmlSync.ok, true);
  assert.equal(allowedXmlSync.status, "synced");
  const installedXmlAfter = await readFile(
    path.join(modDir, "custom_items", "session_charm", "item.xml"),
    "utf8",
  );
  assert.match(installedXmlAfter, /quality="3"/);

  // 5. Icon / art edit -> restart-required
  await createSamplePackage(pkgDir, {
    specOverrides: { quality: 3 },
    lua: makeTestLua(1.25),
    iconRgba: { r: 20, g: 180, b: 240, alpha: 1 },
  });

  const artOpen = await classifyPackageSyncImpact(pkgDir, modDir, { isaacRunning: true });
  assert.equal(artOpen.impact, "restart-required");
  assert.equal(artOpen.reloadAction, "restart");
  assert.equal(artOpen.canSyncNow, false);
  assert.ok(artOpen.changedFiles.some((f) => f.kind === "art" && f.reason === "modified"));

  const refusedArtSync = await syncWorkbenchPackage(pkgDir, modDir, { isaacRunning: true });
  assert.equal(refusedArtSync.ok, false);
  assert.equal(refusedArtSync.status, "restart-required");
});

test("syncWorkbenchPackage rejects invalid package before mutating targetModDir", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tboi-sync-invalid-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const pkgDir = path.join(dir, "pkg");
  const modDir = path.join(dir, "mods", "live_sprite_swap_demo");
  await mkdir(modDir, { recursive: true });

  await createSamplePackage(pkgDir);
  // Corrupt item.lua with forbidden os.execute call
  await writeFile(
    path.join(pkgDir, PACKAGE_FILES.LUA),
    'os.execute("calc")\nreturn {}\n',
    "utf8",
  );

  const result = await syncWorkbenchPackage(pkgDir, modDir, { isaacRunning: false });
  assert.equal(result.ok, false);
  assert.equal(result.status, "validation-failed");
  assert.deepEqual(result.copied, []);
  assert.equal(result.validation.valid, false);
  assert.equal(
    await pathExists(path.join(modDir, "custom_items", "session_charm", "item.lua")),
    false,
  );
  assert.equal(
    await pathExists(path.join(modDir, "resources", "gfx", "items", "collectibles", "custom", "session_charm.png")),
    false,
  );
});

test("launchRepentogonLauncher enforces process checks, missing prerequisite reporting, and detached spawn with zero save-slot args", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tboi-launch-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const launcherPath = path.join(dir, "REPENTOGONLauncher", "REPENTOGONLauncher.exe");
  await mkdir(path.dirname(launcherPath), { recursive: true });
  await writeFile(launcherPath, "stub", "utf8");

  let spawnCalls = 0;
  const trackingSpawner = () => {
    spawnCalls++;
    return { pid: 1234, unref() {} };
  };

  // 1. Refuses when Isaac is already running
  const isaacAlreadyOpen = await launchRepentogonLauncher({
    detectProcesses: async () => ({
      state: "running",
      isaacRunning: true,
      launcherRunning: false,
      pids: [777],
      message: "Isaac is running.",
    }),
    launcherPath,
    spawnProcess: trackingSpawner,
  });
  assert.equal(isaacAlreadyOpen.ok, false);
  assert.equal(isaacAlreadyOpen.status, "already-running");
  assert.equal(spawnCalls, 0);

  // 2. Refuses when REPENTOGON launcher is already running
  const launcherAlreadyOpen = await launchRepentogonLauncher({
    detectProcesses: async () => ({
      state: "closed",
      isaacRunning: false,
      launcherRunning: true,
      pids: [555],
      message: "Launcher open.",
    }),
    launcherPath,
    spawnProcess: trackingSpawner,
  });
  assert.equal(launcherAlreadyOpen.ok, false);
  assert.equal(launcherAlreadyOpen.status, "already-running");
  assert.equal(spawnCalls, 0);

  // 3. Reports missing prerequisite when launcher is absent
  const missingLauncher = await launchRepentogonLauncher({
    detectProcesses: async () => ({
      state: "closed",
      isaacRunning: false,
      launcherRunning: false,
      pids: [],
      message: "Closed.",
    }),
    env: {},
    spawnProcess: trackingSpawner,
  });
  assert.equal(missingLauncher.ok, false);
  assert.equal(missingLauncher.status, "missing-prerequisite");
  assert.match(missingLauncher.message, /Missing prerequisite/i);
  assert.equal(spawnCalls, 0);

  // 4. Launches detached with zero save-slot arguments when closed & present
  const spawnInvocations = [];
  let unrefCalled = false;
  const launched = await launchRepentogonLauncher({
    detectProcesses: async () => ({
      state: "closed",
      isaacRunning: false,
      launcherRunning: false,
      pids: [],
      message: "Closed.",
    }),
    launcherPath,
    env: {},
    spawnProcess(command, args, opts) {
      spawnInvocations.push({ command, args, opts });
      return {
        pid: 43210,
        on() {},
        unref() {
          unrefCalled = true;
        },
      };
    },
  });

  assert.equal(launched.ok, true);
  assert.equal(launched.status, "launched");
  assert.equal(launched.launcherPath, path.resolve(launcherPath));
  assert.equal(launched.pid, 43210);
  assert.match(launched.message, /Save File 2 or 3/i);
  assert.equal(spawnInvocations.length, 1);
  assert.equal(spawnInvocations[0].command, path.resolve(launcherPath));
  assert.deepEqual(spawnInvocations[0].args, []);
  assert.equal(spawnInvocations[0].opts.detached, true);
  assert.equal(spawnInvocations[0].opts.stdio, "ignore");
  assert.equal(unrefCalled, true);
});

test("getReloadGuidance gives accurate luamod, restart, launch, and Save File 2/3 instructions", () => {
  const targetModDir = "C:\\Games\\Isaac\\mods\\live_sprite_swap_demo";

  const luaOpen = getReloadGuidance({
    targetModDir,
    isaacRunning: true,
    impact: "lua-only",
  });
  assert.equal(luaOpen.action, "luamod");
  assert.equal(luaOpen.reloadCommand, "luamod live_sprite_swap_demo");
  assert.ok(luaOpen.steps.some((step) => step.includes("luamod live_sprite_swap_demo")));
  assert.match(luaOpen.saveSafetyNote, /Save File 2 or 3/i);

  const restartOpen = getReloadGuidance({
    targetModDir,
    isaacRunning: true,
    impact: "restart-required",
  });
  assert.equal(restartOpen.action, "restart");
  assert.ok(restartOpen.steps.some((step) => /Close Isaac/i.test(step)));
  assert.match(restartOpen.saveSafetyNote, /Save File 2 or 3/i);

  const closedLaunch = getReloadGuidance({
    targetModDir,
    isaacRunning: false,
    impact: "none",
  });
  assert.equal(closedLaunch.action, "launch");
  assert.ok(closedLaunch.steps.some((step) => /Launch/i.test(step)));
  assert.match(closedLaunch.saveSafetyNote, /Save File 2 or 3/i);
});

test("syncWorkbenchPackage merges items.xml, writes registry.lua, wires main.lua loader, and preserves previously installed custom items", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tboi-sync-manifest-wiring-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const modDir = path.join(dir, "mods", "live_sprite_swap_demo");
  await mkdir(path.join(modDir, "content"), { recursive: true });
  await writeFile(
    path.join(modDir, "content", "items.xml"),
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<items gfxroot="gfx/items/" version="1">',
      '  <passive name="Generated Passive 00" description="Generated passive item" gfx="ember_orb.png" quality="3" />',
      "</items>",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    path.join(modDir, "main.lua"),
    'local Demo = RegisterMod("Live Sprite Swap Demo", 1)\nIsaac.DebugString("loaded")\n',
    "utf8",
  );

  const firstPkg = path.join(dir, "pkg_first");
  const secondPkg = path.join(dir, "pkg_second");
  await createSamplePackage(firstPkg, {
    specOverrides: { itemId: "wall_spark", name: "Wall Spark", quality: 2 },
    lua: makeTestLua(0.6),
  });
  await createSamplePackage(secondPkg, {
    specOverrides: { itemId: "ember_blade", name: "Ember Blade", quality: 3 },
    lua: makeTestLua(1.1),
  });

  // Sync first package when Isaac is closed -> merges items.xml, writes registry.lua, appends loader hook
  const firstSync = await syncWorkbenchPackage(firstPkg, modDir, {
    isaacRunning: false,
    draftId: "draft-wall",
    revisionId: "rev-0002",
  });
  assert.equal(firstSync.ok, true);
  assert.equal(firstSync.status, "synced");
  assert.ok(firstSync.copied.includes("content/items.xml"));
  assert.ok(firstSync.copied.includes("custom_items/registry.lua"));
  assert.ok(firstSync.copied.includes("main.lua"));

  const itemsXmlAfterFirst = await readFile(path.join(modDir, "content", "items.xml"), "utf8");
  assert.match(itemsXmlAfterFirst, /name="Generated Passive 00"/);
  assert.match(itemsXmlAfterFirst, /name="Wall Spark"/);
  assert.doesNotMatch(itemsXmlAfterFirst, /id="wall_spark"/);

  const mainLuaAfterFirst = await readFile(path.join(modDir, "main.lua"), "utf8");
  assert.match(mainLuaAfterFirst, /pcall\(include, "custom_items\.registry"\)/);
  assert.match(mainLuaAfterFirst, /customItemsRegistry\.registerAll\(Demo\)/);

  const registryAfterFirst = await readFile(path.join(modDir, "custom_items", "registry.lua"), "utf8");
  assert.match(registryAfterFirst, /id = "wall_spark"/);
  assert.match(registryAfterFirst, /revisionId = "rev-0002"/);
  assert.match(registryAfterFirst, /draftId = "draft-wall"/);

  // Immediately re-checking impact reports "none"
  const impactAfterFirst = await classifyPackageSyncImpact(firstPkg, modDir, { isaacRunning: true });
  assert.equal(impactAfterFirst.impact, "none");

  // Syncing second item preserves Wall Spark in both items.xml and registry.lua, and keeps main.lua idempotent
  const secondSync = await syncWorkbenchPackage(secondPkg, modDir, {
    isaacRunning: false,
    draftId: "draft-ember",
    revisionId: "rev-0001",
  });
  assert.equal(secondSync.ok, true);
  assert.equal(secondSync.status, "synced");
  assert.equal(secondSync.copied.includes("main.lua"), false);

  const itemsXmlAfterSecond = await readFile(path.join(modDir, "content", "items.xml"), "utf8");
  assert.match(itemsXmlAfterSecond, /name="Wall Spark"/);
  assert.match(itemsXmlAfterSecond, /name="Ember Blade"/);

  const registryAfterSecond = await readFile(path.join(modDir, "custom_items", "registry.lua"), "utf8");
  assert.match(registryAfterSecond, /id = "wall_spark"/);
  assert.match(registryAfterSecond, /revisionId = "rev-0002"/);
  assert.match(registryAfterSecond, /id = "ember_blade"/);
  assert.match(registryAfterSecond, /revisionId = "rev-0001"/);

  // Lua-only edit on first item while Isaac is open succeeds without mutating items.xml
  await createSamplePackage(firstPkg, {
    specOverrides: { itemId: "wall_spark", name: "Wall Spark", quality: 2 },
    lua: makeTestLua(0.95),
  });
  const luaImpact = await classifyPackageSyncImpact(firstPkg, modDir, { isaacRunning: true });
  assert.equal(luaImpact.impact, "lua-only");

  const luaOnlySync = await syncWorkbenchPackage(firstPkg, modDir, {
    isaacRunning: true,
    draftId: "draft-wall",
    revisionId: "rev-0003",
  });
  assert.equal(luaOnlySync.ok, true);
  assert.equal(luaOnlySync.status, "synced-lua-only");
  assert.equal(luaOnlySync.copied.includes("content/items.xml"), false);
  const registryAfterLuaSync = await readFile(path.join(modDir, "custom_items", "registry.lua"), "utf8");
  assert.match(registryAfterLuaSync, /revisionId = "rev-0003"/);
  assert.match(registryAfterLuaSync, /id = "ember_blade"/);
});

