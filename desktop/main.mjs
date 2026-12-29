import { assetPreviewDataUrl, readAssetPreviews } from "../bridge/asset-preview.mjs";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { app, BrowserWindow, ipcMain, shell } from "electron";
import {
  classifyPackageSyncImpact,
  detectIsaacProcesses,
  getReloadGuidance,
  launchRepentogonLauncher,
  resolveSessionPaths,
  syncWorkbenchPackage,
} from "../bridge/isaac-session.mjs";
import {
  authorItemPackage,
  createAuthorProvider,
  createHttpModelComplete,
  sanitizeAuthorErrorMessage,
  saveEditedItemPackage,
} from "../bridge/item-author.mjs";
import {
  computeBufferHash,
  isPathInside,
  PACKAGE_FILES,
} from "../bridge/item-package.mjs";
import { validateItemPackage } from "../bridge/item-validate.mjs";
import {
  createScenarioStore,
  inspectIsaacLogScenario,
} from "../bridge/log-scenarios.mjs";
import {
  configuredArtBackend,
  generateWorkbenchArt,
  sanitizeArtErrorMessage,
} from "../bridge/workbench-art.mjs";
import { createWorkbenchStore } from "../bridge/workbench-store.mjs";
import { createItemLibrary } from "../bridge/item-library.mjs";
import { inferItemIntent } from "../bridge/item-intent.mjs";
import { buildChatPackage } from "../bridge/item-build.mjs";
import { assertItemEffect } from "../bridge/item-effect.mjs";
import { installChatItem, uninstallChatItem } from "../bridge/item-install.mjs";
import { createItemChat } from "./item-chat.mjs";
import { createItemEditor } from "./item-editor.mjs";
import { createItemProjects } from "../bridge/item-project.mjs";
import { createComfyLauncher } from "../bridge/comfy-launcher.mjs";
import { collectWorkbenchStatus } from "./status.mjs";

const isSmokeTest = process.argv.includes("--smoke-test");
const repoRoot = path.resolve(import.meta.dirname, "..");
const defaultSamplePackageDir = path.join(repoRoot, "content-contract", "samples", "ember-charm");
const preloadPath = path.join(import.meta.dirname, "preload.cjs");
const indexHtmlPath = path.resolve(import.meta.dirname, "..", "workbench", "index.html");

function resolvePackageDir(packageDir) {
  if (typeof packageDir === "string" && packageDir.trim().length > 0) {
    return path.resolve(repoRoot, packageDir.trim());
  }
  return defaultSamplePackageDir;
}

function isSamplePackageDir(targetDir) {
  const resolvedTarget = path.resolve(targetDir);
  const resolvedSample = path.resolve(defaultSamplePackageDir);
  return process.platform === "win32"
    ? resolvedTarget.toLowerCase() === resolvedSample.toLowerCase()
    : resolvedTarget === resolvedSample;
}

async function readTextOptional(filePath) {
  try {
    return await readFile(filePath, "utf8");
  } catch {
    return "";
  }
}

async function readBufferOptional(filePath) {
  try {
    return await readFile(filePath);
  } catch {
    return null;
  }
}

async function readPngDataUrlOptional(filePath) {
  try {
    const buf = await readFile(filePath);
    if (
      buf.byteLength >= 8 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47
    ) {
      return `data:image/png;base64,${buf.toString("base64")}`;
    }
    return null;
  } catch {
    return null;
  }
}

async function inspectItemPackage(packageDir, meta = {}) {
  const targetDir = resolvePackageDir(packageDir);
  const [validation, rawSpec, xml, lua, iconDataUrl] = await Promise.all([
    validateItemPackage(targetDir),
    readTextOptional(path.join(targetDir, PACKAGE_FILES.SPEC)),
    readTextOptional(path.join(targetDir, PACKAGE_FILES.XML)),
    readTextOptional(path.join(targetDir, PACKAGE_FILES.LUA)),
    readPngDataUrlOptional(path.join(targetDir, PACKAGE_FILES.ICON)),
  ]);

  let spec = null;
  if (rawSpec) {
    try {
      spec = JSON.parse(rawSpec);
    } catch {
      spec = null;
    }
  }

  const previews = validation.valid ? await readAssetPreviews(targetDir, spec) : {};
  const isSample = isSamplePackageDir(targetDir);
  const luaSha256 = lua ? computeBufferHash(Buffer.from(lua, "utf8")) : null;
  const reviewState =
    meta.reviewState !== undefined
      ? meta.reviewState
      : isSample
        ? {
            approved: true,
            approvedAt: "hand-authored-sample",
            luaSha256,
            isSample: true,
          }
        : null;

  const relativeLabel = path.relative(repoRoot, targetDir).replaceAll("\\", "/");
  return {
    packageDir: targetDir,
    packageLabel:
      relativeLabel && !relativeLabel.startsWith("..") ? relativeLabel : targetDir,
    itemId: typeof spec?.itemId === "string" ? spec.itemId : validation.itemId,
    spec,
    xml,
    lua,
    luaSha256,
    iconDataUrl,
    tearDataUrl: null,
    ...previews,
    validation,
    isSample,
    reviewState,
  };
}

let smokeTempDir = null;
function createStoreForProcess() {
  if (isSmokeTest) {
    smokeTempDir = mkdtempSync(path.join(os.tmpdir(), "tboi-workbench-smoke-"));
    return createWorkbenchStore({ baseDir: path.join(smokeTempDir, "drafts") });
  }
  return createWorkbenchStore();
}

const workbenchStore = createStoreForProcess();
const workbenchPackagesDir = path.resolve(workbenchStore.baseDir, "..", "packages");
const scenarioStore = createScenarioStore({ draftsDir: workbenchStore.baseDir });

let mainWindow = null;

function isConsoleErrorLevel(event) {
  return event?.level === "error" || event?.level === 3;
}

function getConsoleMessage(event) {
  return String(event?.message ?? "");
}

function cleanupSmokeTempDir() {
  if (!smokeTempDir) return;
  try {
    rmSync(smokeTempDir, { recursive: true, force: true });
  } catch {
    // Ignore temp cleanup failure on exit.
  }
  smokeTempDir = null;
}

function generateNewDraftId() {
  const stamp = new Date()
    .toISOString()
    .replace(/[-:.TZ]/g, "")
    .slice(0, 14);
  return `draft-${stamp}-${randomBytes(4).toString("hex")}`;
}

function formatRevisionId(num) {
  return `rev-${String(num).padStart(4, "0")}`;
}

function createMainWindow() {
  const win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1080,
    minHeight: 700,
    show: !isSmokeTest,
    title: "Item Workbench",
    backgroundColor: "#161311",
    webPreferences: {
      ...(isSmokeTest && { partition: "workbench-smoke" }),
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event) => {
    event.preventDefault();
  });

  return win;
}

async function runSmokeTest(win) {
  const errors = [];
  win.webContents.on("console-message", (event) => {
    if (isConsoleErrorLevel(event)) errors.push(getConsoleMessage(event));
  });
  const timeout = setTimeout(() => {
    console.error("Launcher check timed out.");
    app.exit(1);
  }, 20000);
  try {
    await win.loadFile(indexHtmlPath);
    const result = await win.webContents.executeJavaScript(`
      (async () => {
        const api = window.workbenchApi;
        const items = await api.listItems();
        const select = selector => document.querySelector(selector);
        async function ready() {
          const deadline = Date.now() + 8000;
          while (select("#sequence").disabled && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 25));
          }
          if (select("#error").textContent || select("#sequence").disabled) {
            throw new Error(select("#error").textContent || "Workbench did not become ready.");
          }
        }
        await ready();
        if (select("dialog") || select("#chatbot-panel").hidden) throw new Error("Expected the Chatbot tab.");
        select("#example").click();
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 32;
        canvas.getContext("2d").fillRect(0, 0, 32, 32);
        const png = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
        const clipboardData = new DataTransfer();
        clipboardData.items.add(new File([png], "reference.png", { type: "image/png" }));
        document.querySelector("#message").dispatchEvent(new ClipboardEvent("paste", {
          clipboardData, bubbles: true, cancelable: true,
        }));
        const deadline = Date.now() + 2000;
        const preview = () => document.querySelector("footer img");
        while (!preview() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
        await preview()?.decode();
        const reference = Boolean(preview()?.naturalWidth);
        const enabled = !document.querySelector("#send").disabled;
        await ready();
        select("#sequence").click();
        if (select("#sequence-panel").hidden || select("#ed-empty").hidden) throw new Error("Missing sequence starter.");
        select("#ed-example").click();
        await ready();
        const editor = Boolean(select("#ed-map svg") && select("#ed-stage canvas"));
        if (!editor || select("#ed-build").disabled || !select("#install").disabled) {
          throw new Error("Casino preview or draft actions unavailable.");
        }
        select(".stage-cues button:nth-child(2)").click();
        if (select(".stage-transport span").textContent !== "60 / 78") throw new Error("Preview seek failed.");
        select('#ed-map [data-tool="effect"]').click();
        select("#ed-map .map-canvas").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        if (select('#ed-map [data-id="effect"]')?.getAttribute("aria-pressed") !== "true") {
          throw new Error("Effect placement failed.");
        }
        select("#ed-undo").click();
        if (select('#ed-map [data-id="effect"]')) throw new Error("Undo failed.");
        const pressEnter = selector => select(selector).dispatchEvent(new KeyboardEvent("keydown", {
          key: "Enter", bubbles: true,
        }));
        select('#ed-map [data-tool="part"]').click();
        pressEnter("#ed-map .map-canvas");
        select('#ed-map [data-tool="arrow"]').click();
        pressEnter('#ed-map [data-kind="trigger"]');
        pressEnter('#ed-map [data-id="part"]');
        const connection = Boolean(select('#ed-map [data-from="spin"][data-to="part"]'));
        select("#ed-undo").click();
        select("#ed-undo").click();
        select("#assets").click();
        select("#ed-art .art-folder").click();
        const assets = !select("#assets-panel").hidden && Boolean(select("#ed-art .art-film button"));
        select("#ed-art .art-add").click();
        if (select("#ed-art .art-importer").hidden) throw new Error("Asset import options did not open.");
        select("#advanced").click();
        await ready();
        const advanced = !select("#advanced-panel").hidden && select("#ed-fields input")?.value === "Casino Wheel";
        select("#chatbot").click();
        if (select("#chatbot-panel").hidden || select("#ed-name").textContent !== "Casino Wheel") {
          throw new Error("Tab switch lost the project.");
        }
        const buttons = Array.from(document.querySelectorAll("button"));
        return {
          library: Array.isArray(items) && document.querySelector("#count").textContent === String(items.length),
          advanced, enabled, reference, editor, connection, assets,
          tokens: Boolean(document.querySelector("#composer #token-limit")?.checkValidity()),
          composer: Boolean(document.querySelector("textarea")),
          send: buttons.some(b => /send/i.test(b.textContent + b.title + b.getAttribute("aria-label"))),
          newItem: buttons.some(b => /new item/i.test(b.textContent + b.title + b.getAttribute("aria-label"))),
          chat: typeof api.sendMessage === "function" && typeof api.openItem === "function",
        };
      })()
    `);
    if (errors.length || !Object.values(result).every(Boolean)) {
      throw new Error(JSON.stringify({ result, errors }));
    }
    console.log(JSON.stringify({ ok: true, ...result }));
    app.exit(0);
  } catch (error) {
    console.error("Launcher check failed", error.message);
    app.exit(1);
  } finally {
    clearTimeout(timeout);
    cleanupSmokeTempDir();
  }
}

function isBlockedSecretPath(filePath) {
  if (typeof filePath !== "string" || !filePath.trim()) return true;
  const base = path.basename(filePath).toLowerCase();
  return base === ".env" || base.startsWith(".env.");
}

async function handleSyncPackage(packageDirOrOptions) {
  if (isSmokeTest) {
    return {
      ok: false,
      status: "smoke-blocked",
      copied: [],
      message: "Smoke test mode: mod sync is disabled to keep tests isolated.",
    };
  }

  const opts =
    packageDirOrOptions && typeof packageDirOrOptions === "object"
      ? packageDirOrOptions
      : { packageDir: packageDirOrOptions };

  const targetPkgDir = resolvePackageDir(opts.packageDir);
  const paths = await resolveSessionPaths();

  if (isSamplePackageDir(targetPkgDir)) {
    return syncWorkbenchPackage(targetPkgDir, paths.modDir, {
      requireReview: false,
    });
  }

  let authoritativeReviewState = null;
  if (typeof opts.draftId === "string" && typeof opts.revisionId === "string") {
    try {
      const rev = await workbenchStore.getRevision(opts.draftId, opts.revisionId);
      if (rev?.packagePath && path.resolve(rev.packagePath) === path.resolve(targetPkgDir)) {
        authoritativeReviewState = rev.reviewState ?? null;
      }
    } catch {
      authoritativeReviewState = null;
    }
  } else if (opts.reviewState && typeof opts.reviewState === "object") {
    authoritativeReviewState = opts.reviewState;
  }

  return syncWorkbenchPackage(targetPkgDir, paths.modDir, {
    requireReview: true,
    reviewState: authoritativeReviewState,
    draftId: typeof opts.draftId === "string" ? opts.draftId : undefined,
    revisionId: typeof opts.revisionId === "string" ? opts.revisionId : undefined,
  });
}

async function handleReloadGuidance(packageDir) {
  const targetPkgDir = resolvePackageDir(packageDir);
  const [paths, isaac] = await Promise.all([
    resolveSessionPaths(),
    detectIsaacProcesses(),
  ]);
  let plan = null;
  if (paths.modDir) {
    try {
      plan = await classifyPackageSyncImpact(targetPkgDir, paths.modDir, {
        isaacRunning: isaac.isaacRunning,
      });
    } catch {
      plan = null;
    }
  }
  const guidance = getReloadGuidance({
    targetModDir: paths.modDir,
    isaacRunning: isaac.isaacRunning,
    impact: plan?.impact ?? "none",
  });
  return {
    ok: true,
    guidance,
    plan,
    isaac,
    paths: {
      modDir: paths.modDir,
      modFolderName: paths.modFolderName,
      logPath: paths.logPath,
      logExists: paths.logExists,
      launcherFound: paths.launcher.found,
    },
  };
}

async function handleLaunchRepentogon() {
  if (isSmokeTest) {
    return {
      ok: false,
      status: "smoke-blocked",
      message: "Smoke test mode: REPENTOGON launch is disabled.",
    };
  }
  const paths = await resolveSessionPaths();
  return launchRepentogonLauncher({
    gameDir: paths.gameDir,
    repentogonDir: paths.repentogonDir,
  });
}

async function handleOpenLog() {
  const paths = await resolveSessionPaths();
  if (!paths.logPath || isBlockedSecretPath(paths.logPath)) {
    return {
      ok: false,
      status: "invalid-log-path",
      logPath: null,
      message: "Refusing to open an invalid or disallowed log path.",
    };
  }
  if (!paths.logExists) {
    return {
      ok: false,
      status: "missing-log",
      logPath: paths.logPath,
      message: `Isaac log file not found at ${paths.logPath}. Launch Isaac once and select Save File 2 or 3 to generate log.txt.`,
    };
  }
  if (isSmokeTest) {
    return {
      ok: true,
      status: "smoke-skipped",
      logPath: paths.logPath,
      message: "Smoke test mode: external log open skipped.",
    };
  }
  const openError = await shell.openPath(paths.logPath);
  if (openError) {
    return {
      ok: false,
      status: "open-failed",
      logPath: paths.logPath,
      message: `Could not open Isaac log: ${openError}`,
    };
  }
  return {
    ok: true,
    status: "opened",
    logPath: paths.logPath,
    message: `Opened Isaac log at ${paths.logPath}.`,
  };
}

async function handleGenerateArt(rawInput = {}) {
  const input = rawInput && typeof rawInput === "object" ? rawInput : {};
  const requestedBackend =
    typeof input.backend === "string" && input.backend.trim().length > 0
      ? input.backend.trim().toLowerCase()
      : "placeholder";
  const effectiveBackend = isSmokeTest ? "placeholder" : requestedBackend;

  try {
    const result = await generateWorkbenchArt({
      name: typeof input.name === "string" ? input.name : "",
      prompt: typeof input.prompt === "string" ? input.prompt : "",
      itemType: input.itemType === "active" ? "active" : "passive",
      quality: Number.isInteger(Number(input.quality)) ? Number(input.quality) : 3,
      hasCustomTears: Boolean(input.hasCustomTears),
      backend: effectiveBackend,
      seed: typeof input.seed === "string" ? input.seed : "",
    });

    return {
      ok: true,
      backendRequested: result.backendRequested,
      backendUsed: result.backendUsed,
      ...(result.fallbackReason ? { fallbackReason: result.fallbackReason } : {}),
      icon: {
        width: result.icon.width,
        height: result.icon.height,
        sha256: result.icon.sha256,
        dataUrl: result.icon.dataUrl,
      },
      tear: result.tear
        ? {
            width: result.tear.width,
            height: result.tear.height,
            pixelsSha256: result.tear.pixelsSha256,
            atlasSha256: result.tear.atlasSha256,
            anm2Sha256: result.tear.anm2Sha256,
            dataUrl: await assetPreviewDataUrl(result.tear.atlasBuffer, result.tear.anm2Xml),
            defaultAnimation: "RegularTear6",
            variantCount: new Set(result.tear.variants.map(variant => variant.name)).size,
            variants: result.tear.variants.map((variant) => ({
              name: variant.name,
              cellIndex: variant.cellIndex,
              fitWidth: variant.fitWidth,
              fitHeight: variant.fitHeight,
              measuredBounds: variant.measuredBounds,
              opaquePixels: variant.opaquePixels,
            })),
          }
        : null,
    };
  } catch (error) {
    return {
      ok: false,
      code: error?.code || "ART_GENERATION_FAILED",
      backendRequested: effectiveBackend,
      error: sanitizeArtErrorMessage(error?.message || "Art generation failed."),
    };
  }
}

async function resolveNextRevisionTarget(draftId, parentRevisionId) {
  if (typeof draftId === "string" && draftId.trim().length > 0) {
    const existing = await workbenchStore.getDraft(draftId.trim());
    const nextRevisionNumber = existing.draft.latestRevisionNumber + 1;
    const effectiveParentId = parentRevisionId || existing.draft.latestRevisionId;
    const parentRevision =
      existing.revisions.find((rev) => rev.revisionId === effectiveParentId) ||
      existing.revisions[existing.revisions.length - 1] ||
      null;
    return {
      isNewDraft: false,
      draftId: existing.draft.draftId,
      revisionId: formatRevisionId(nextRevisionNumber),
      parentRevisionId: effectiveParentId,
      parentRevision,
    };
  }
  return {
    isNewDraft: true,
    draftId: generateNewDraftId(),
    revisionId: formatRevisionId(1),
    parentRevisionId: null,
    parentRevision: null,
  };
}

async function handleAuthorItem(rawInput = {}) {
  const input = rawInput && typeof rawInput === "object" ? rawInput : {};
  const requestedMode =
    typeof input.providerMode === "string" && input.providerMode.trim().length > 0
      ? input.providerMode.trim().toLowerCase()
      : "template";
  const effectiveMode = isSmokeTest ? "template" : requestedMode;

  const requestedArtBackend =
    typeof input.artBackend === "string" && input.artBackend.trim().length > 0
      ? input.artBackend.trim().toLowerCase()
      : "placeholder";
  const effectiveArtBackend = isSmokeTest ? "placeholder" : requestedArtBackend;

  const title = typeof input.title === "string" ? input.title : "";
  const prompt = typeof input.prompt === "string" ? input.prompt : "";
  const refinement = typeof input.refinement === "string" ? input.refinement : "";
  const notes = typeof input.notes === "string" ? input.notes : "";
  const quality = Number.isInteger(Number(input.quality)) ? Number(input.quality) : 3;
  const itemType = input.itemType === "active" ? "active" : "passive";
  const hasCustomTears = Boolean(input.hasCustomTears);

  try {
    const target = await resolveNextRevisionTarget(input.draftId, input.parentRevisionId);
    const provider = createAuthorProvider({ mode: effectiveMode });

    const authored = await authorItemPackage({
      draftId: target.draftId,
      revisionId: target.revisionId,
      packagesDir: workbenchPackagesDir,
      provider,
      artBackend: effectiveArtBackend,
      input: {
        title,
        prompt,
        refinement,
        quality,
        itemType,
        hasCustomTears,
        notes,
      },
    });

    const artifacts = {
      backendRequested: authored.art.backendRequested,
      backendUsed: authored.art.backendUsed,
      iconSha256: authored.art.icon.sha256,
      hasCustomTears: Boolean(authored.spec?.hasCustomTears),
      ...(authored.art.tear
        ? {
            tearPixelsSha256: authored.art.tear.pixelsSha256,
            tearAtlasSha256: authored.art.tear.atlasSha256,
            tearAnm2Sha256: authored.art.tear.anm2Sha256,
          }
        : {}),
    };

    const revisionPayload = {
      title: title || authored.spec?.name || "",
      prompt,
      refinement,
      quality,
      itemType,
      notes,
      packagePath: authored.packageDir,
      spec: authored.spec,
      validationReport: authored.validationReport,
      reviewState: authored.reviewState,
      authoring: authored.authoring,
      artifacts,
    };

    const saved = target.isNewDraft
      ? await workbenchStore.createDraft({
          draftId: target.draftId,
          ...revisionPayload,
        })
      : await workbenchStore.saveRevision(target.draftId, {
          ...revisionPayload,
          parentRevisionId: target.parentRevisionId,
        });

    const packageView = await inspectItemPackage(authored.packageDir, {
      reviewState: authored.reviewState,
    });

    return {
      ok: true,
      draft: saved.draft,
      revision: saved.revision,
      packageView,
    };
  } catch (error) {
    return {
      ok: false,
      code: error?.code || "AUTHOR_ITEM_FAILED",
      error: sanitizeAuthorErrorMessage(error?.message || "Item authoring failed."),
    };
  }
}

async function handleSaveAuthoredEdits(rawInput = {}) {
  const input = rawInput && typeof rawInput === "object" ? rawInput : {};

  let spec = input.spec;
  if (typeof spec === "string") {
    try {
      spec = JSON.parse(spec);
    } catch (error) {
      return {
        ok: false,
        code: "INVALID_SPEC_JSON",
        error: `Spec JSON could not be parsed: ${error?.message || String(error)}`,
      };
    }
  }
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
    return {
      ok: false,
      code: "INVALID_SPEC_JSON",
      error: "Spec must be a valid JSON object before saving edited revision.",
    };
  }

  const xml = typeof input.xml === "string" ? input.xml : "";
  const lua = typeof input.lua === "string" ? input.lua : "";
  const title = typeof input.title === "string" ? input.title : String(spec.name || "");
  const prompt = typeof input.prompt === "string" ? input.prompt : "";
  const refinement = typeof input.refinement === "string" ? input.refinement : "";
  const notes = typeof input.notes === "string" ? input.notes : "";
  const quality =
    Number.isInteger(Number(input.quality)) && Number(input.quality) >= 0 && Number(input.quality) <= 4
      ? Number(input.quality)
      : Number.isInteger(spec.quality) && spec.quality >= 0 && spec.quality <= 4
        ? spec.quality
        : 3;
  const itemType =
    input.itemType === "active" || input.itemType === "passive"
      ? input.itemType
      : spec.itemType === "active"
        ? "active"
        : "passive";

  try {
    const target = await resolveNextRevisionTarget(input.draftId, input.parentRevisionId);
    const packageDir = path.resolve(workbenchPackagesDir, target.draftId, target.revisionId);
    if (!isPathInside(workbenchPackagesDir, packageDir)) {
      throw new Error("Target package directory escapes workbench packages root.");
    }

    const sourceDir =
      typeof input.sourcePackageDir === "string" && input.sourcePackageDir.trim()
        ? path.resolve(input.sourcePackageDir.trim())
        : target.parentRevision?.packagePath
          ? path.resolve(target.parentRevision.packagePath)
          : null;

    let iconBuffer = sourceDir
      ? await readBufferOptional(path.join(sourceDir, PACKAGE_FILES.ICON))
      : null;

    let tearAssets = null;
    if (spec.hasCustomTears === true) {
      const atlasRel = spec.tearAssets?.atlas || PACKAGE_FILES.TEAR_ATLAS;
      const anm2Rel = spec.tearAssets?.anm2 || PACKAGE_FILES.TEAR_ANM2;
      const existingAtlas = sourceDir
        ? await readBufferOptional(path.resolve(sourceDir, atlasRel))
        : null;
      const existingAnm2 = sourceDir
        ? await readTextOptional(path.resolve(sourceDir, anm2Rel))
        : "";
      if (existingAtlas && existingAnm2) {
        tearAssets = {
          [atlasRel]: existingAtlas,
          [anm2Rel]: existingAnm2,
        };
      }
    }

    if (!iconBuffer || (spec.hasCustomTears === true && !tearAssets)) {
      const generated = await generateWorkbenchArt({
        name: String(spec.name || title || "Custom Item"),
        prompt,
        itemType,
        quality,
        hasCustomTears: Boolean(spec.hasCustomTears),
        backend: "placeholder",
        seed: `${target.draftId}:${target.revisionId}`,
      });
      if (!iconBuffer) iconBuffer = generated.icon.buffer;
      if (spec.hasCustomTears === true && !tearAssets && generated.tear) {
        tearAssets = {
          atlasBuffer: generated.tear.atlasBuffer,
          anm2Xml: generated.tear.anm2Xml,
        };
      }
    }

    const previousReviewState =
      target.parentRevision?.reviewState ?? input.previousReviewState ?? null;

    const edited = await saveEditedItemPackage({
      packageDir,
      spec,
      xml,
      lua,
      iconBuffer,
      tearAssets,
      reviewedByHuman: Boolean(input.reviewedByHuman),
      previousReviewState,
    });

    const artifacts = {
      iconSha256: computeBufferHash(iconBuffer),
      hasCustomTears: Boolean(spec.hasCustomTears),
      editedByHuman: true,
    };

    const revisionPayload = {
      title: title || String(spec.name || ""),
      prompt,
      refinement,
      quality,
      itemType,
      notes,
      packagePath: edited.packageDir,
      spec: edited.spec,
      validationReport: edited.validationReport,
      reviewState: edited.reviewState,
      artifacts,
    };

    const saved = target.isNewDraft
      ? await workbenchStore.createDraft({
          draftId: target.draftId,
          ...revisionPayload,
        })
      : await workbenchStore.saveRevision(target.draftId, {
          ...revisionPayload,
          parentRevisionId: target.parentRevisionId,
        });

    const packageView = await inspectItemPackage(edited.packageDir, {
      reviewState: edited.reviewState,
    });

    return {
      ok: true,
      draft: saved.draft,
      revision: saved.revision,
      packageView,
    };
  } catch (error) {
    return {
      ok: false,
      code: error?.code || "SAVE_EDITS_FAILED",
      error: sanitizeAuthorErrorMessage(error?.message || "Failed to save edited item revision."),
    };
  }
}

async function handleInspectLogScenario(rawInput = {}) {
  const input = rawInput && typeof rawInput === "object" ? rawInput : {};
  const draftId =
    typeof input.draftId === "string" && input.draftId.trim() ? input.draftId.trim() : null;
  const revisionId =
    typeof input.revisionId === "string" && input.revisionId.trim()
      ? input.revisionId.trim()
      : null;
  const itemId =
    typeof input.itemId === "string" && input.itemId.trim() ? input.itemId.trim() : null;
  const savedOnly = Boolean(input.savedOnly);

  let targetLogPath = null;
  if (typeof input.logPath === "string" && input.logPath.trim()) {
    targetLogPath = path.resolve(input.logPath.trim());
  } else if (isSmokeTest) {
    targetLogPath = path.join(smokeTempDir, "fixture-log.txt");
  } else if (!savedOnly) {
    const paths = await resolveSessionPaths();
    targetLogPath = paths.logPath;
  }

  if (targetLogPath && isBlockedSecretPath(targetLogPath)) {
    return {
      ok: false,
      code: "DISALLOWED_LOG_PATH",
      error: "Refusing to read an invalid or disallowed log path.",
    };
  }

  try {
    return await inspectIsaacLogScenario({
      draftId,
      revisionId,
      itemId,
      logPath: targetLogPath,
      scenarioStore,
      savedOnly,
    });
  } catch (error) {
    return {
      ok: false,
      code: error?.code || "LOG_SCENARIO_INSPECT_FAILED",
      error: error?.message || "Failed to inspect Isaac log scenario.",
    };
  }
}

async function handleRecordScenarioResult(rawInput = {}) {
  const input = rawInput && typeof rawInput === "object" ? rawInput : {};
  const draftId =
    typeof input.draftId === "string" && input.draftId.trim() ? input.draftId.trim() : null;
  const revisionId =
    typeof input.revisionId === "string" && input.revisionId.trim()
      ? input.revisionId.trim()
      : null;

  let enrichedItemId =
    typeof input.itemId === "string" && input.itemId.trim() ? input.itemId.trim() : null;
  let enrichedScenario = input.scenario;

  if (draftId && revisionId && (!enrichedItemId || !enrichedScenario)) {
    try {
      const rev = await workbenchStore.getRevision(draftId, revisionId);
      if (!enrichedItemId && typeof rev?.spec?.itemId === "string") {
        enrichedItemId = rev.spec.itemId;
      }
      if (!enrichedScenario && rev?.spec?.testScenario) {
        enrichedScenario = {
          setup: rev.spec.testScenario.setup || "",
          action: rev.spec.testScenario.action || "",
          expected:
            input.expectedResult || rev.spec.testScenario.expected || "",
        };
      }
    } catch {
      // Proceed with caller-provided values; recordScenarioResult validates draftId/revisionId.
    }
  }

  try {
    const saved = await scenarioStore.recordScenarioResult({
      draftId,
      revisionId,
      itemId: enrichedItemId,
      status: input.status,
      saveSlot: input.saveSlot,
      scenario: enrichedScenario,
      expectedResult: input.expectedResult,
      observedResult: input.observedResult,
      gameVersion: input.gameVersion,
      repentogonVersion: input.repentogonVersion,
      truncatedError: input.truncatedError,
      structuredEvents: input.structuredEvents,
    });
    return {
      ok: true,
      report: saved.report,
      latestSavedResult: saved.latest,
      savedResults: saved.savedResults,
    };
  } catch (error) {
    return {
      ok: false,
      code: error?.code || "RECORD_SCENARIO_FAILED",
      error: error?.message || "Failed to record scenario result.",
    };
  }
}

const comfy = createComfyLauncher();
let artStatus = "";
function reportArtStatus(message) {
  artStatus = message;
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("workbench:art-status", message);
}

async function warmArtServer() {
  if (isSmokeTest || await configuredArtBackend() !== "comfyui") return;
  if ((await detectIsaacProcesses()).state !== "closed") return;
  await comfy.ensure(reportArtStatus);
  reportArtStatus("");
}

const rootDir = path.dirname(workbenchStore.baseDir);
const itemServices = {
  rootDir,
  library: createItemLibrary({ rootDir }),
  projects: createItemProjects({ rootDir }),
  infer: inferItemIntent,
  build: buildChatPackage,
  checkEffect: assertItemEffect,
  install: installChatItem,
  uninstall: uninstallChatItem,
  modelClient: createHttpModelComplete({ onMetrics: metrics => console.info("Item generation", metrics) }),
  getBackend: configuredArtBackend,
  async ensureArt(onProgress) {
    await comfy.ensure(onProgress);
    reportArtStatus("");
  },
  async getSession() {
    const { state } = await detectIsaacProcesses();
    return { state, targetModDir: (await resolveSessionPaths()).modDir };
  },
  smoke: isSmokeTest,
};
const itemChat = createItemChat(itemServices);
const editor = createItemEditor({ ...itemServices, chat: itemChat });

ipcMain.handle("workbench:editor", async (event, input) => {
  try {
    return await editor(input, update => {
      if (!event.sender.isDestroyed()) event.sender.send("workbench:editor-progress", update);
    });
  } catch (error) {
    throw new Error(sanitizeAuthorErrorMessage(error.message).slice(0, 500));
  }
});

ipcMain.handle("workbench:get-art-status", () => artStatus);
ipcMain.handle("workbench:list-items", () => itemChat.list());
ipcMain.handle("workbench:open-item", (_event, itemId) => itemChat.open(itemId));
ipcMain.handle("workbench:resume-conversation", (_event, id) => itemChat.resume(id));
ipcMain.handle("workbench:delete-item", (_event, itemId) => itemChat.remove(itemId));
ipcMain.handle("workbench:sync-item", (_event, itemId) => itemChat.sync(itemId));
ipcMain.handle("workbench:send-message", async (event, input) => {
  try {
    return await itemChat.send(input, (message) => {
      if (!event.sender.isDestroyed()) event.sender.send("workbench:progress", message);
    });
  } catch (error) {
    throw new Error(sanitizeAuthorErrorMessage(error.message).slice(0, 300));
  }
});

ipcMain.handle("workbench:get-status", async (_event, packageDir) =>
  collectWorkbenchStatus({ packageDir: resolvePackageDir(packageDir) }),
);
ipcMain.handle("workbench:list-drafts", async () => workbenchStore.listDrafts());
ipcMain.handle("workbench:get-draft", async (_event, draftId) => workbenchStore.getDraft(draftId));
ipcMain.handle("workbench:create-draft", async (_event, input) => workbenchStore.createDraft(input));
ipcMain.handle("workbench:save-revision", async (_event, draftId, input) =>
  workbenchStore.saveRevision(draftId, input),
);
ipcMain.handle("workbench:validate-package", async (_event, packageDir) =>
  validateItemPackage(resolvePackageDir(packageDir)),
);
ipcMain.handle("workbench:inspect-package", async (_event, packageDir) =>
  inspectItemPackage(packageDir),
);
ipcMain.handle("workbench:sync-package", async (_event, packageDirOrOptions) =>
  handleSyncPackage(packageDirOrOptions),
);
ipcMain.handle("workbench:reload-guidance", async (_event, packageDir) =>
  handleReloadGuidance(packageDir),
);
ipcMain.handle("workbench:launch-repentogon", async () => handleLaunchRepentogon());
ipcMain.handle("workbench:open-log", async () => handleOpenLog());
ipcMain.handle("workbench:generate-art", async (_event, input) => handleGenerateArt(input));
ipcMain.handle("workbench:author-item", async (_event, input) => handleAuthorItem(input));
ipcMain.handle("workbench:save-authored-edits", async (_event, input) =>
  handleSaveAuthoredEdits(input),
);
ipcMain.handle("workbench:inspect-log-scenario", async (_event, input) =>
  handleInspectLogScenario(input),
);
ipcMain.handle("workbench:record-scenario-result", async (_event, input) =>
  handleRecordScenarioResult(input),
);

app.whenReady().then(async () => {
  mainWindow = createMainWindow();
  if (isSmokeTest) {
    await runSmokeTest(mainWindow);
    return;
  }

  void warmArtServer().catch(error => reportArtStatus(sanitizeArtErrorMessage(error.message).slice(0, 240)));
  await mainWindow.loadFile(indexHtmlPath);

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      mainWindow = createMainWindow();
      mainWindow.loadFile(indexHtmlPath);
    }
  });
});

app.on("window-all-closed", () => {
  if (!isSmokeTest && process.platform !== "darwin") {
    app.quit();
  }
});
