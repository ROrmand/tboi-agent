import { execFile, spawn } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { promisify } from "node:util";
import { detect as detectInstalledPaths } from "../scripts/setup/detect.mjs";
import {
  CustomItemsManifestError,
  isCollectibleInItemsXml,
  syncCustomCollectiblesToMod,
} from "./custom-items-manifest.mjs";
import { isReviewApprovedForPackage } from "./item-author.mjs";
import {
  buildPackageSyncEntries,
  computeFileHash,
  isPathInside,
  ItemPackageError,
  PACKAGE_FILES,
  readItemPackage,
} from "./item-package.mjs";
import { validateItemPackage } from "./item-validate.mjs";
import { syncCustomPackages } from "./sync-mod.mjs";

const execFileAsync = promisify(execFile);

export const LAUNCHER_EXE_NAME = "REPENTOGONLauncher.exe";
export const ISAAC_EXE_NAME = "isaac-ng.exe";
export const DEFAULT_MOD_FOLDER_NAME = "live_sprite_swap_demo";
export const SAVE_SAFETY_NOTE =
  "Always test on Save File 2 or 3 only. Never use Save File 1; the workbench never selects or modifies save slots.";

async function isRegularFile(filePath) {
  if (typeof filePath !== "string" || !filePath.trim()) return false;
  try {
    const info = await stat(filePath);
    return info.isFile();
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return false;
    throw error;
  }
}

export function parseTasklistCsv(stdout) {
  const isaacPids = [];
  const launcherPids = [];
  const text = typeof stdout === "string" ? stdout : "";

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('"')) continue;
    const match = line.match(/^"([^"]+)","(\d+)"/);
    if (!match) continue;
    const imageName = match[1].toLowerCase();
    const pid = Number(match[2]);
    if (!Number.isInteger(pid)) continue;
    if (imageName === ISAAC_EXE_NAME) {
      isaacPids.push(pid);
    } else if (imageName === LAUNCHER_EXE_NAME.toLowerCase()) {
      launcherPids.push(pid);
    }
  }

  return {
    isaacRunning: isaacPids.length > 0,
    launcherRunning: launcherPids.length > 0,
    isaacPids,
    launcherPids,
    pids: [...isaacPids, ...launcherPids],
  };
}

function formatProcessStatus(parsed) {
  const isaacPids = Array.isArray(parsed?.isaacPids) ? parsed.isaacPids : [];
  const launcherPids = Array.isArray(parsed?.launcherPids) ? parsed.launcherPids : [];
  const isaacRunning = Boolean(parsed?.isaacRunning ?? isaacPids.length > 0);
  const launcherRunning = Boolean(parsed?.launcherRunning ?? launcherPids.length > 0);
  const pids = Array.isArray(parsed?.pids)
    ? parsed.pids
    : [...isaacPids, ...launcherPids];

  if (parsed?.state === "error") {
    return {
      state: "error",
      isaacRunning: false,
      launcherRunning: false,
      isaacPids: [],
      launcherPids: [],
      pids: [],
      message:
        typeof parsed.message === "string" && parsed.message.trim()
          ? parsed.message.trim()
          : "Isaac process detection failed.",
    };
  }

  if (isaacRunning) {
    const pidSummary = isaacPids.length > 0 ? ` (PID ${isaacPids.join(", ")})` : "";
    const launcherNote = launcherRunning ? " (REPENTOGON launcher also open)" : "";
    return {
      state: "running",
      isaacRunning: true,
      launcherRunning,
      isaacPids,
      launcherPids,
      pids,
      message:
        typeof parsed?.message === "string" && parsed.message.trim()
          ? parsed.message.trim()
          : `Isaac is running${pidSummary}${launcherNote}.`,
    };
  }

  if (launcherRunning) {
    const pidSummary = launcherPids.length > 0 ? ` (PID ${launcherPids.join(", ")})` : "";
    return {
      state: "closed",
      isaacRunning: false,
      launcherRunning: true,
      isaacPids,
      launcherPids,
      pids,
      message:
        typeof parsed?.message === "string" && parsed.message.trim()
          ? parsed.message.trim()
          : `Isaac is closed; REPENTOGON launcher is open${pidSummary}.`,
    };
  }

  return {
    state: "closed",
    isaacRunning: false,
    launcherRunning: false,
    isaacPids: [],
    launcherPids: [],
    pids: [],
    message:
      typeof parsed?.message === "string" && parsed.message.trim()
        ? parsed.message.trim()
        : "Isaac and REPENTOGON launcher are closed.",
  };
}

export async function detectIsaacProcesses(options = {}) {
  const {
    platform = process.platform,
    exec = execFileAsync,
    timeoutMs = 3000,
    probe,
  } = options;

  if (typeof probe === "function") {
    const raw = await probe({ platform, timeoutMs });
    return formatProcessStatus(raw);
  }

  if (platform !== "win32") {
    return {
      state: "error",
      isaacRunning: false,
      launcherRunning: false,
      isaacPids: [],
      launcherPids: [],
      pids: [],
      message: `Isaac process detection requires Windows (current platform: ${platform}).`,
    };
  }

  try {
    const { stdout } = await exec("tasklist.exe", ["/FO", "CSV", "/NH"], {
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
    });
    if (!/^"[^"]+","\d+"/m.test(stdout)) {
      return formatProcessStatus({ state: "error", message: "No readable process list." });
    }
    return formatProcessStatus(parseTasklistCsv(stdout));
  } catch (error) {
    return formatProcessStatus({
      state: "error",
      message: error?.message || "Isaac process detection failed.",
    });
  }
}

function isDirectIsaacExe(candidatePath) {
  return path.basename(candidatePath).toLowerCase() === ISAAC_EXE_NAME;
}

export async function detectRepentogonLauncher(options = {}) {
  const hasExplicitEnv = options.env !== undefined;
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const fileExists = options.fileExists ?? isRegularFile;
  const homeDir =
    options.homeDir !== undefined
      ? options.homeDir
      : env.USERPROFILE ?? (hasExplicitEnv ? null : os.homedir());
  const localAppData =
    options.localAppData !== undefined ? options.localAppData : env.LOCALAPPDATA ?? null;

  const rawCandidates = [];
  const explicit =
    typeof options.launcherPath === "string" && options.launcherPath.trim()
      ? options.launcherPath.trim()
      : typeof env.REPENTOGON_LAUNCHER_PATH === "string" && env.REPENTOGON_LAUNCHER_PATH.trim()
        ? env.REPENTOGON_LAUNCHER_PATH.trim()
        : null;

  let rejectedDirectIsaac = false;
  if (explicit) {
    const resolvedExplicit = path.resolve(explicit);
    if (isDirectIsaacExe(resolvedExplicit)) {
      rejectedDirectIsaac = true;
    } else {
      rawCandidates.push(resolvedExplicit);
    }
  }

  if (homeDir) {
    rawCandidates.push(path.resolve(homeDir, "REPENTOGONLauncher", LAUNCHER_EXE_NAME));
  }
  if (localAppData) {
    rawCandidates.push(path.resolve(localAppData, "REPENTOGONLauncher", LAUNCHER_EXE_NAME));
  }
  if (typeof options.repentogonDir === "string" && options.repentogonDir.trim()) {
    rawCandidates.push(path.resolve(options.repentogonDir.trim(), LAUNCHER_EXE_NAME));
  }
  if (typeof options.gameDir === "string" && options.gameDir.trim()) {
    rawCandidates.push(path.resolve(options.gameDir.trim(), LAUNCHER_EXE_NAME));
  }

  const searchedPaths = [];
  const seen = new Set();
  for (const candidate of rawCandidates) {
    const key = platform === "win32" ? candidate.toLowerCase() : candidate;
    if (seen.has(key)) continue;
    seen.add(key);
    searchedPaths.push(candidate);
  }

  for (const candidate of searchedPaths) {
    if (await fileExists(candidate)) {
      return {
        found: true,
        path: candidate,
        searchedPaths,
        message: `REPENTOGON launcher found at ${candidate}.`,
      };
    }
  }

  const directNote = rejectedDirectIsaac
    ? " Refusing to launch isaac-ng.exe directly; configure REPENTOGONLauncher.exe instead."
    : "";
  return {
    found: false,
    path: null,
    searchedPaths,
    message:
      `Missing prerequisite: official ${LAUNCHER_EXE_NAME} was not found.` +
      directNote +
      " Install the official REPENTOGON launcher separately or set REPENTOGON_LAUNCHER_PATH" +
      ` (checked: ${searchedPaths.join(", ")}).`,
  };
}

export async function resolveSessionPaths(options = {}) {
  const fileExists = options.fileExists ?? isRegularFile;
  const detectPaths = options.detectPaths ?? detectInstalledPaths;

  let detected = null;
  const needsDetection =
    !options.gameDir || !options.modDir || !options.repentogonDir || !options.logPath;

  if (needsDetection) {
    try {
      const detectOpts = {};
      if (options.gameDir) detectOpts["isaac-directory"] = options.gameDir;
      if (options.modDir) detectOpts["mod-directory"] = options.modDir;
      if (options.repentogonDir) detectOpts["repentogon-directory"] = options.repentogonDir;
      detected = await detectPaths(detectOpts, options.rootDir);
    } catch {
      detected = null;
    }
  }

  const gameDir = options.gameDir
    ? path.resolve(options.gameDir)
    : detected?.game
      ? path.resolve(detected.game)
      : null;
  const modDir = options.modDir
    ? path.resolve(options.modDir)
    : detected?.mod
      ? path.resolve(detected.mod)
      : null;
  const repentogonDir = options.repentogonDir
    ? path.resolve(options.repentogonDir)
    : detected?.repentogon
      ? path.resolve(detected.repentogon)
      : null;
  const logPath = options.logPath
    ? path.resolve(options.logPath)
    : detected?.log
      ? path.resolve(detected.log)
      : null;

  const modFolderName = modDir ? path.basename(modDir) : DEFAULT_MOD_FOLDER_NAME;
  const [logExists, launcher] = await Promise.all([
    logPath ? fileExists(logPath) : Promise.resolve(false),
    detectRepentogonLauncher({
      launcherPath: options.launcherPath,
      env: options.env,
      homeDir: options.homeDir,
      localAppData: options.localAppData,
      repentogonDir,
      gameDir,
      platform: options.platform,
      fileExists,
    }),
  ]);

  return {
    gameDir,
    modDir,
    modFolderName,
    repentogonDir,
    logPath,
    logExists,
    launcher,
  };
}

export async function classifyPackageSyncImpact(
  packageDir,
  targetModDir,
  { isaacRunning = false } = {},
) {
  if (typeof targetModDir !== "string" || !targetModDir.trim()) {
    throw new ItemPackageError(
      "INVALID_ARGUMENT",
      "targetModDir must be a non-empty directory path",
    );
  }

  const resolvedTargetDir = path.resolve(targetModDir);
  const modFolderName = path.basename(resolvedTargetDir) || DEFAULT_MOD_FOLDER_NAME;
  const reloadCommand = `luamod ${modFolderName}`;
  const entries = await buildPackageSyncEntries(packageDir);

  const allDiffs = [];
  let itemXmlInstalled = false;
  let iconInstalled = false;

  for (const entry of entries) {
    const destPath = path.resolve(resolvedTargetDir, entry.targetRelative);
    if (!isPathInside(resolvedTargetDir, destPath)) {
      throw new ItemPackageError(
        "UNSAFE_SYNC_TARGET",
        `Sync target escapes mod directory: ${entry.targetRelative}`,
      );
    }

    const baseName = path.posix.basename(entry.targetRelative);
    const destExists = await isRegularFile(destPath);
    if (baseName === PACKAGE_FILES.XML) {
      itemXmlInstalled = destExists;
    } else if (entry.kind === "art" && entry.targetRelative.startsWith("resources/gfx/items/collectibles/custom/")) {
      iconInstalled = destExists;
    }

    if (!destExists) {
      allDiffs.push({
        targetRelative: entry.targetRelative,
        kind: entry.kind,
        reason: "added",
      });
      continue;
    }

    const [sourceHash, destHash] = await Promise.all([
      computeFileHash(entry.sourcePath),
      computeFileHash(destPath),
    ]);
    if (sourceHash !== destHash) {
      allDiffs.push({
        targetRelative: entry.targetRelative,
        kind: entry.kind,
        reason: "modified",
      });
    }
  }

  const targetItemsXmlPath = path.join(resolvedTargetDir, "content", "items.xml");
  if (await isRegularFile(targetItemsXmlPath)) {
    const pkg = await readItemPackage(packageDir);
    const targetItemsXml = await readFile(targetItemsXmlPath, "utf8");
    const collectibleInItemsXml = isCollectibleInItemsXml(targetItemsXml, {
      itemId: pkg.spec.itemId,
      spec: pkg.spec,
      xml: pkg.xml,
    });
    if (!collectibleInItemsXml) {
      itemXmlInstalled = false;
      allDiffs.push({
        targetRelative: "content/items.xml",
        kind: "xml",
        reason: "modified",
      });
    }

    const registryPath = path.join(resolvedTargetDir, "custom_items", "registry.lua");
    const registryExists = await isRegularFile(registryPath);
    if (!registryExists) {
      allDiffs.push({
        targetRelative: "custom_items/registry.lua",
        kind: "lua",
        reason: "added",
      });
    } else {
      const registrySource = await readFile(registryPath, "utf8");
      if (!registrySource.includes(`id = "${pkg.spec.itemId}"`)) {
        allDiffs.push({
          targetRelative: "custom_items/registry.lua",
          kind: "lua",
          reason: "modified",
        });
      }
    }

    const mainLuaPath = path.join(resolvedTargetDir, "main.lua");
    if (await isRegularFile(mainLuaPath)) {
      const mainLuaSource = await readFile(mainLuaPath, "utf8");
      if (!/["']custom_items\.registry["']/.test(mainLuaSource)) {
        allDiffs.push({
          targetRelative: "main.lua",
          kind: "lua",
          reason: "modified",
        });
      }
    }
  }

  const runtimeDiffs = allDiffs.filter(
    (entry) => path.posix.basename(entry.targetRelative) !== PACKAGE_FILES.MANIFEST,
  );
  const itemAlreadyInstalled = itemXmlInstalled && iconInstalled;

  let impact;
  let reloadAction;
  let canSyncNow;
  let changedFiles;
  let message;

  if (!itemAlreadyInstalled) {
    impact = "restart-required";
    reloadAction = "restart";
    canSyncNow = !isaacRunning;
    changedFiles = allDiffs;
    message = isaacRunning
      ? "New collectible or missing XML/icon requires a full restart. Close Isaac before syncing, then launch REPENTOGON and select Save File 2 or 3."
      : "New collectible requires full sync before launch. Sync now, then launch REPENTOGON and select Save File 2 or 3.";
  } else if (runtimeDiffs.length === 0) {
    impact = "none";
    reloadAction = "none";
    canSyncNow = true;
    changedFiles = [];
    message = `Installed mod (${modFolderName}) matches this package. ${SAVE_SAFETY_NOTE}`;
  } else if (runtimeDiffs.every((entry) => entry.kind === "lua" && entry.reason === "modified")) {
    impact = "lua-only";
    reloadAction = isaacRunning ? "luamod" : "launch";
    canSyncNow = true;
    changedFiles = runtimeDiffs;
    message = isaacRunning
      ? `Lua-only change detected. Sync now and run "${reloadCommand}" in the REPENTOGON debug console (Save File 2 or 3 only).`
      : "Lua-only change detected while Isaac is closed. Sync now, then launch REPENTOGON and select Save File 2 or 3.";
  } else {
    impact = "restart-required";
    reloadAction = "restart";
    canSyncNow = !isaacRunning;
    changedFiles = allDiffs;
    message = isaacRunning
      ? "XML or art changes require a full restart. Close Isaac before syncing, then launch REPENTOGON and select Save File 2 or 3."
      : "XML or art changes detected while Isaac is closed. Sync now, then launch REPENTOGON and select Save File 2 or 3.";
  }

  return {
    impact,
    reloadAction,
    canSyncNow,
    isaacRunning: Boolean(isaacRunning),
    changedFiles,
    modFolderName,
    reloadCommand,
    message,
  };
}

export function getReloadGuidance({
  targetModDir = null,
  isaacRunning = false,
  impact = "none",
} = {}) {
  const modFolderName =
    typeof targetModDir === "string" && targetModDir.trim()
      ? path.basename(path.resolve(targetModDir.trim()))
      : DEFAULT_MOD_FOLDER_NAME;
  const reloadCommand = `luamod ${modFolderName}`;
  const running = Boolean(isaacRunning);

  if (impact === "restart-required") {
    if (running) {
      return {
        modFolderName,
        reloadCommand,
        isaacRunning: true,
        impact,
        action: "restart",
        title: "Full restart required",
        summary:
          "XML, art, or new collectible ID changes are only read at startup. Close Isaac before syncing and relaunching.",
        steps: [
          "Close Isaac (isaac-ng.exe) and any open REPENTOGON launcher window.",
          "Click Sync in the workbench to copy the validated allowlisted package files.",
          "Click Launch to start the official REPENTOGON launcher.",
          "Select Save File 2 or 3 in game (never Save File 1) and test your item.",
        ],
        saveSafetyNote: SAVE_SAFETY_NOTE,
      };
    }

    return {
      modFolderName,
      reloadCommand,
      isaacRunning: false,
      impact,
      action: "restart",
      title: "Sync & launch to load XML/art changes",
      summary:
        "Isaac is closed. Sync the allowlisted package files first, then launch REPENTOGON to load the updated collectible.",
      steps: [
        "Click Sync in the workbench to copy the validated allowlisted package files.",
        "Click Launch to start the official REPENTOGON launcher.",
        "Select Save File 2 or 3 in game (never Save File 1) and test your item.",
      ],
      saveSafetyNote: SAVE_SAFETY_NOTE,
    };
  }

  if (impact === "lua-only") {
    if (running) {
      return {
        modFolderName,
        reloadCommand,
        isaacRunning: true,
        impact,
        action: "luamod",
        title: "Lua hot-reload ready (luamod)",
        summary: `Only Lua changed. Sync Lua while Isaac stays open, then run "${reloadCommand}" in the REPENTOGON debug console.`,
        steps: [
          "Click Sync to copy only the updated Lua file into the installed mod.",
          "Switch to your open Isaac window on Save File 2 or 3 and open the debug console (~).",
          `Run: ${reloadCommand}`,
          "Re-run your item test scenario and click Open log to verify there are no Lua errors.",
        ],
        saveSafetyNote: SAVE_SAFETY_NOTE,
      };
    }

    return {
      modFolderName,
      reloadCommand,
      isaacRunning: false,
      impact,
      action: "launch",
      title: "Sync Lua & launch Isaac",
      summary:
        "Isaac is closed. Sync the updated package files, then launch REPENTOGON to test on Save File 2 or 3.",
      steps: [
        "Click Sync to copy the updated allowlisted package files.",
        "Click Launch to open the official REPENTOGON launcher.",
        "Select Save File 2 or 3 in game (never Save File 1) and verify your Lua changes.",
      ],
      saveSafetyNote: SAVE_SAFETY_NOTE,
    };
  }

  if (running) {
    return {
      modFolderName,
      reloadCommand,
      isaacRunning: true,
      impact: "none",
      action: "luamod",
      title: "Isaac session open — ready for luamod",
      summary: `Installed mod files match this package. To reload Lua in your open session, run "${reloadCommand}".`,
      steps: [
        "Switch to your open Isaac window on Save File 2 or 3 and open the debug console (~).",
        `Run: ${reloadCommand}`,
        "Use Open log to inspect log.txt after reloading.",
      ],
      saveSafetyNote: SAVE_SAFETY_NOTE,
    };
  }

  return {
    modFolderName,
    reloadCommand,
    isaacRunning: false,
    impact: "none",
    action: "launch",
    title: "Isaac is closed — ready to launch",
    summary:
      "Installed mod files match this package. Launch REPENTOGON when you are ready to test on Save File 2 or 3.",
    steps: [
      "Click Launch to start the official REPENTOGON launcher.",
      "Start Isaac from the launcher and select Save File 2 or 3 (never Save File 1).",
      `Once Isaac is running, Lua-only edits can be reloaded via "${reloadCommand}".`,
    ],
    saveSafetyNote: SAVE_SAFETY_NOTE,
  };
}

export async function syncWorkbenchPackage(packageDir, targetModDir, options = {}) {
  if (options.requireReview === true) {
    let luaSource = null;
    try {
      luaSource = await readFile(
        path.join(path.resolve(packageDir), PACKAGE_FILES.LUA),
        "utf8",
      );
    } catch {
      luaSource = null;
    }
    if (!isReviewApprovedForPackage(options.reviewState, luaSource)) {
      return {
        ok: false,
        status: "review-required",
        copied: [],
        message: "Review and approve the item Lua before syncing to Isaac.",
      };
    }
  }

  if (typeof targetModDir !== "string" || !targetModDir.trim()) {
    return {
      ok: false,
      status: "missing-mod-dir",
      copied: [],
      message: "Installed Isaac mod directory was not detected. Configure ISAAC_MOD_DIRECTORY or verify your Isaac install.",
    };
  }

  const validatePackage = options.validatePackage ?? validateItemPackage;
  const syncPackages = options.syncPackages ?? syncCustomPackages;
  const detectProcesses = options.detectProcesses ?? detectIsaacProcesses;

  const validation = await validatePackage(packageDir);
  if (!validation?.valid) {
    const summary = validation?.truncatedSummary || "Package failed offline validation.";
    return {
      ok: false,
      status: "validation-failed",
      copied: [],
      validation,
      message: `Offline validation failed before sync:\n${summary}`,
    };
  }

  let processStatus;
  if (typeof options.isaacRunning === "boolean") {
    processStatus = {
      state: options.isaacRunning ? "running" : "closed",
      isaacRunning: options.isaacRunning,
      launcherRunning: false,
      pids: [],
      message: options.isaacRunning ? "Isaac is running." : "Isaac is closed.",
    };
  } else {
    try {
      processStatus = await detectProcesses(options.processOptions);
    } catch (error) {
      processStatus = formatProcessStatus({
        state: "error",
        message: error?.message || "Isaac process detection failed.",
      });
    }
  }

  if (processStatus.state === "error") {
    return {
      ok: false,
      status: "process-check-failed",
      copied: [],
      validation,
      message: `Refusing to sync because Isaac process status could not be verified: ${processStatus.message}`,
    };
  }

  const isaacRunning = Boolean(processStatus.isaacRunning);
  const plan = await classifyPackageSyncImpact(packageDir, targetModDir, { isaacRunning });
  const guidance = getReloadGuidance({
    targetModDir,
    isaacRunning,
    impact: plan.impact,
  });

  if (isaacRunning && plan.impact === "restart-required") {
    return {
      ok: false,
      status: "restart-required",
      copied: [],
      plan,
      validation,
      reloadCommand: plan.reloadCommand,
      guidance,
      message: "Close Isaac before syncing XML/art/new collectible changes, then sync and launch.",
    };
  }

  const useCollectiblesManifest =
    !options.syncPackages &&
    (await isRegularFile(path.join(path.resolve(targetModDir), "content", "items.xml")));
  const pkgDescriptor = {
    packageDir,
    draftId: options.draftId,
    revisionId: options.revisionId,
  };

  if (isaacRunning && plan.impact === "lua-only") {
    if (useCollectiblesManifest) {
      try {
        const syncResult = await syncCustomCollectiblesToMod([pkgDescriptor], targetModDir, {
          luaOnly: true,
          mergeItemsXml: false,
          preserveInstalled: true,
          ensureMainLuaLoader: true,
          isaacRunning: true,
        });
        const copied = [
          ...syncResult.copied,
          syncResult.registryPath,
          ...(syncResult.mainLuaUpdated ? ["main.lua"] : []),
        ];
        return {
          ok: true,
          status: "synced-lua-only",
          copied,
          plan,
          validation,
          reloadCommand: plan.reloadCommand,
          guidance,
          message: `Synced ${copied.length} Lua file(s) while Isaac is open. Run "${plan.reloadCommand}" in the REPENTOGON debug console (Save File 2 or 3 only).`,
        };
      } catch (error) {
        if (error instanceof CustomItemsManifestError) {
          return {
            ok: false,
            status: "sync-failed",
            code: error.code,
            copied: [],
            plan,
            validation,
            reloadCommand: plan.reloadCommand,
            guidance,
            message: error.message,
          };
        }
        throw error;
      }
    }
    const syncResult = await syncPackages([packageDir], targetModDir, { luaOnly: true });
    return {
      ok: true,
      status: "synced-lua-only",
      copied: syncResult.copied,
      plan,
      validation,
      reloadCommand: plan.reloadCommand,
      guidance,
      message: `Synced ${syncResult.copied.length} Lua file(s) while Isaac is open. Run "${plan.reloadCommand}" in the REPENTOGON debug console (Save File 2 or 3 only).`,
    };
  }

  if (isaacRunning && plan.impact === "none") {
    return {
      ok: true,
      status: "up-to-date",
      copied: [],
      plan,
      validation,
      reloadCommand: plan.reloadCommand,
      guidance,
      message: `Installed mod (${plan.modFolderName}) is already up to date. Run "${plan.reloadCommand}" in your open Save File 2 or 3 session if you want to reload Lua.`,
    };
  }

  if (useCollectiblesManifest) {
    try {
      const syncResult = await syncCustomCollectiblesToMod([pkgDescriptor], targetModDir, {
        luaOnly: false,
        mergeItemsXml: true,
        preserveInstalled: true,
        ensureMainLuaLoader: true,
        isaacRunning: false,
      });
      const copied = [
        ...syncResult.copied,
        syncResult.registryPath,
        ...(syncResult.itemsXmlPath ? [syncResult.itemsXmlPath] : []),
        ...(syncResult.mainLuaUpdated ? ["main.lua"] : []),
      ];
      return {
        ok: true,
        status: "synced",
        copied,
        plan,
        validation,
        reloadCommand: plan.reloadCommand,
        guidance,
        message: `Synced ${copied.length} allowlisted file(s) to ${plan.modFolderName} (merged content/items.xml and updated custom_items/registry.lua). Launch REPENTOGON and select Save File 2 or 3 in game.`,
      };
    } catch (error) {
      if (error instanceof CustomItemsManifestError) {
        return {
          ok: false,
          status: "sync-failed",
          code: error.code,
          copied: [],
          plan,
          validation,
          reloadCommand: plan.reloadCommand,
          guidance,
          message: error.message,
        };
      }
      throw error;
    }
  }

  const syncResult = await syncPackages([packageDir], targetModDir, { luaOnly: false });
  return {
    ok: true,
    status: "synced",
    copied: syncResult.copied,
    plan,
    validation,
    reloadCommand: plan.reloadCommand,
    guidance,
    message: `Synced ${syncResult.copied.length} allowlisted file(s) to ${plan.modFolderName}. Launch REPENTOGON and select Save File 2 or 3 in game.`,
  };
}

export async function launchRepentogonLauncher(options = {}) {
  const detectProcesses = options.detectProcesses ?? detectIsaacProcesses;
  const detectLauncher = options.detectLauncher ?? detectRepentogonLauncher;
  const spawnProcess = options.spawnProcess ?? spawn;

  let processStatus;
  try {
    processStatus = await detectProcesses(options.processOptions);
  } catch (error) {
    processStatus = formatProcessStatus({
      state: "error",
      message: error?.message || "Isaac process detection failed.",
    });
  }
  if (processStatus.state === "error") {
    return {
      ok: false,
      status: "process-check-failed",
      message: `Cannot launch REPENTOGON because process detection failed: ${processStatus.message}`,
    };
  }

  if (processStatus.isaacRunning || processStatus.launcherRunning) {
    const message = processStatus.isaacRunning
      ? "Isaac is already running. Use luamod for Lua-only changes, or close Isaac before relaunching."
      : "REPENTOGON launcher is already open. Use the existing launcher window and select Save File 2 or 3 in game.";
    return {
      ok: false,
      status: "already-running",
      isaacRunning: processStatus.isaacRunning,
      launcherRunning: processStatus.launcherRunning,
      pids: processStatus.pids,
      message,
    };
  }

  const launcher = await detectLauncher({
    launcherPath: options.launcherPath,
    env: options.env,
    homeDir: options.homeDir,
    localAppData: options.localAppData,
    repentogonDir: options.repentogonDir,
    gameDir: options.gameDir,
    platform: options.platform,
    fileExists: options.fileExists,
  });

  if (!launcher.found || !launcher.path) {
    return {
      ok: false,
      status: "missing-prerequisite",
      searchedPaths: launcher.searchedPaths ?? [],
      message: launcher.message,
    };
  }

  let child;
  try {
    child = spawnProcess(launcher.path, [], {
      cwd: path.dirname(launcher.path),
      detached: true,
      stdio: "ignore",
      windowsHide: false,
    });
  } catch (error) {
    return {
      ok: false,
      status: "launch-failed",
      launcherPath: launcher.path,
      message: `Failed to start REPENTOGON launcher (${launcher.path}): ${error?.message || String(error)}`,
    };
  }
  if (child && typeof child.on === "function") {
    child.on("error", () => {});
  }
  if (child && typeof child.unref === "function") {
    child.unref();
  }

  return {
    ok: true,
    status: "launched",
    launcherPath: launcher.path,
    pid: typeof child?.pid === "number" ? child.pid : null,
    message: `Launched REPENTOGON launcher (${launcher.path}). Start Isaac from the launcher and select Save File 2 or 3 in game — never use Save File 1.`,
  };
}
