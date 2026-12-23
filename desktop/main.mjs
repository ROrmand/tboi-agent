import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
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
  sanitizeAuthorErrorMessage,
  saveEditedItemPackage,
} from "../bridge/item-author.mjs";
import {
  computeBufferHash,
  isPathInside,
  normalizeSafeRelativePath,
  PACKAGE_FILES,
} from "../bridge/item-package.mjs";
import { validateItemPackage } from "../bridge/item-validate.mjs";
import {
  createScenarioStore,
  inspectIsaacLogScenario,
} from "../bridge/log-scenarios.mjs";
import {
  generateWorkbenchArt,
  sanitizeArtErrorMessage,
} from "../bridge/workbench-art.mjs";
import { createWorkbenchStore } from "../bridge/workbench-store.mjs";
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

  let tearDataUrl = null;
  const tearRel = spec?.tearAssets?.atlas || PACKAGE_FILES.TEAR_ATLAS;
  try {
    const safeTearRel = normalizeSafeRelativePath(tearRel, "tear atlas");
    const tearFullPath = path.resolve(targetDir, safeTearRel);
    if (isPathInside(targetDir, tearFullPath)) {
      tearDataUrl = await readPngDataUrlOptional(tearFullPath);
    }
  } catch {
    tearDataUrl = null;
  }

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
    tearDataUrl,
    validation,
    isSample,
    reviewState,
  };
}

let smokeTempDir = null;
let smokeFixtureLogPath = null;
function createStoreForProcess() {
  if (isSmokeTest && !process.env.WORKBENCH_DRAFTS_DIR) {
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
    title: "Custom Item Workbench",
    backgroundColor: "#0f1218",
    webPreferences: {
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

async function waitForWorkbenchReady(win) {
  return win.webContents.executeJavaScript(`
    (async () => {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const statusBar = document.querySelector("#status-bar");
        const draftsPane = document.querySelector('[data-pane="drafts"]');
        if (
          statusBar && statusBar.dataset.statusLoaded === "true" &&
          draftsPane && draftsPane.dataset.draftsLoaded === "true"
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      const statusBar = document.querySelector("#status-bar");
      const draftsPane = document.querySelector('[data-pane="drafts"]');
      return {
        statusLoaded: statusBar ? statusBar.dataset.statusLoaded === "true" : false,
        draftsLoaded: draftsPane ? draftsPane.dataset.draftsLoaded === "true" : false,
      };
    })();
  `);
}

async function runSmokeTest(win) {
  const consoleErrors = [];
  let loadFailed = null;
  let processGone = null;

  win.webContents.on("console-message", (event) => {
    if (isConsoleErrorLevel(event)) {
      consoleErrors.push(getConsoleMessage(event));
    }
  });

  win.webContents.on("did-fail-load", (_event, errorCode, errorDescription) => {
    loadFailed = `did-fail-load (${errorCode}): ${errorDescription}`;
  });

  win.webContents.on("render-process-gone", (_event, details) => {
    processGone = `render-process-gone: ${details.reason}`;
  });

  const timeoutHandle = setTimeout(() => {
    console.error("Smoke test failed: timed out waiting for workbench renderer.");
    cleanupSmokeTempDir();
    app.exit(1);
  }, 25000);

  try {
    if (smokeTempDir) {
      smokeFixtureLogPath = path.join(smokeTempDir, "fixture-log.txt");
      const smokeStackFrames = Array.from(
        { length: 24 },
        (_, idx) =>
          `\t...mods/live_sprite_swap_demo/custom_items/smoke_wall_breaker/item.lua:${42 + idx}: in function 'wallStep_${idx}'`,
      );
      const fixtureLogContent = [
        "[INFO] - Binding of Isaac: Repentance+ v1.9.7.12.J273",
        '[INFO] - [Lua] [NebiusBridge] state {"run":"smoke-run","save_slot":2,"repentogon_version":"v1.1.3"}',
        '[INFO] - [Lua] [WORKBENCH_SCENARIO] {"itemId":"smoke_wall_breaker","revisionId":"rev-0003","event":"loaded","detail":"Loaded rev-0003"}',
        '[INFO] - [Lua] [WORKBENCH_SCENARIO] {"itemId":"smoke_wall_breaker","revisionId":"rev-0003","event":"assert_pass","detail":"Wall break verified on Save File 3","saveSlot":3}',
        '[INFO] - [Lua] [WORKBENCH_SCENARIO] {"itemId":"smoke_wall_breaker","revisionId":"rev-0004","event":"loaded","detail":"Loaded rev-0004 after edit"}',
        '[INFO] - [Lua] Error in "MC_USE_ITEM" call: ...mods/live_sprite_swap_demo/custom_items/smoke_wall_breaker/item.lua:42: attempt to index a nil value (local \'room\')',
        "stack traceback:",
        ...smokeStackFrames,
      ].join("\n");
      await writeFile(smokeFixtureLogPath, fixtureLogContent, "utf8");
    }

    await new Promise((resolve, reject) => {
      win.webContents.once("did-finish-load", resolve);
      win.webContents.once("did-fail-load", (_event, errorCode, errorDescription) => {
        reject(new Error(`did-fail-load (${errorCode}): ${errorDescription}`));
      });
      win.loadFile(indexHtmlPath).catch(reject);
    });

    const initialReady = await waitForWorkbenchReady(win);

    const inspection = await win.webContents.executeJavaScript(`
      (async () => {
        const root = document.querySelector("#workbench-root");
        const statusBar = document.querySelector("#status-bar");
        const actionsBar = document.querySelector("#actions-bar");
        const panes = ["drafts", "editor", "preview"].map((name) => ({
          name,
          present: Boolean(document.querySelector(\`[data-pane="\${name}"]\`)),
        }));
        const badges = ["app", "bridge", "isaac", "sync", "reload"].map((name) => {
          const el = document.querySelector(\`[data-status-badge="\${name}"]\`);
          return {
            name,
            present: Boolean(el),
            state: el ? el.dataset.state || "" : "",
            text: el ? el.textContent.replace(/\\s+/g, " ").trim() : "",
          };
        });
        const actions = Array.from(document.querySelectorAll("#actions-bar button")).map(
          (button) => ({
            label: button.textContent.trim(),
            action: button.dataset.action || "",
            disabled: button.disabled,
          }),
        );

        const initialEmptyVisible = !document.querySelector("#drafts-empty").hidden;

        const setField = (selector, value) => {
          const el = document.querySelector(selector);
          el.value = value;
          el.dispatchEvent(new Event("input", { bubbles: true }));
        };

        const waitFor = async (predicate, ms = 6000) => {
          const deadline = Date.now() + ms;
          while (Date.now() < deadline) {
            if (predicate()) return true;
            await new Promise((r) => setTimeout(r, 40));
          }
          return false;
        };

        // 1. Validate sample ember-charm first
        document.querySelector('[data-action="validate"]').click();
        const validationPassed = await waitFor(() => {
          const badge = document.querySelector("#validation-overall-badge");
          return Boolean(badge && badge.dataset.validationState === "pass");
        });
        const validationCheckCount = document.querySelectorAll("#validation-checks-list [data-check-id]").length;
        const validationBadgeText = document.querySelector("#validation-overall-badge")?.textContent?.trim() || "";
        const luaPreviewText = document.querySelector("#lua-code-box")?.value || "";
        const iconPreviewImg = document.querySelector("#preview-icon-stage img");

        // 2. Check read-only reload guidance
        document.querySelector('[data-action="reload"]').click();
        const reloadGuidanceLoaded = await waitFor(() => {
          const cmd = document.querySelector("#reload-command-text");
          return Boolean(cmd && cmd.textContent.trim().startsWith("luamod "));
        });
        const reloadCommandText = document.querySelector("#reload-command-text")?.textContent?.trim() || "";
        const saveSafetyText = document.querySelector("#session-save-safety")?.textContent?.trim() || "";

        // 3. Create draft rev-0001 and rev-0002
        setField("#draft-title", "Smoke Wall Breaker");
        setField("#draft-prompt", "Active item that cracks a destructible room wall.");
        setField("#draft-refinement", "6 charges; fails safely on outer perimeter.");
        setField("#draft-notes", "Smoke test rev 1");
        document.querySelector('[data-quality="4"]').click();
        document.querySelector('[data-item-type="active"]').click();
        document.querySelector('[data-action="save-draft"]').click();

        const rev1Saved = await waitFor(
          () => document.querySelectorAll("#revisions-list [data-revision-id]").length === 1,
        );

        setField("#draft-notes", "Smoke test rev 2");
        document.querySelector('[data-action="save-draft"]').click();

        const rev2Saved = await waitFor(
          () => document.querySelectorAll("#revisions-list [data-revision-id]").length === 2,
        );

        const rev1Btn = document.querySelector('#revisions-list [data-revision-id="rev-0001"]');
        if (rev1Btn) rev1Btn.click();
        const historicalShown = await waitFor(() => {
          const banner = document.querySelector("#revision-banner");
          return Boolean(banner && banner.dataset.revisionMode === "historical");
        });
        const rev1NotesRestored = document.querySelector("#draft-notes").value;

        // 4. Placeholder art preview with custom tears
        const customTearsCheckbox = document.querySelector("#draft-custom-tears");
        const artBackendSelect = document.querySelector("#art-backend-select");
        const defaultArtBackend = artBackendSelect ? artBackendSelect.value : "";
        if (customTearsCheckbox) {
          customTearsCheckbox.checked = true;
          customTearsCheckbox.dispatchEvent(new Event("change", { bubbles: true }));
        }
        const generateArtBtn = document.querySelector("#generate-art-btn");
        if (generateArtBtn) generateArtBtn.click();
        const artGenerated = await waitFor(() => {
          const badge = document.querySelector("#art-status-badge");
          const tearImg = document.querySelector("#preview-tear-stage img");
          return Boolean(
            badge &&
            badge.dataset.artState === "ready" &&
            tearImg &&
            tearImg.src.startsWith("data:image/png;base64,"),
          );
        });
        const generatedIconImg = document.querySelector("#preview-icon-stage img");
        const generatedTearImg = document.querySelector("#preview-tear-stage img");
        const artTearSummaryText = document.querySelector("#art-tear-summary")?.textContent?.trim() || "";

        // 5. Milestone 7: Author item via offline template + placeholder (rev-0003)
        const authorModeSelect = document.querySelector("#author-mode-select");
        const defaultAuthorMode = authorModeSelect ? authorModeSelect.value : "";
        document.querySelector('[data-action="generate"]').click();
        const rev3Authored = await waitFor(() => {
          const count = document.querySelectorAll("#revisions-list [data-revision-id]").length;
          const badge = document.querySelector("#review-status-badge");
          const valBadge = document.querySelector("#validation-overall-badge");
          return (
            count === 3 &&
            badge?.dataset.reviewState === "unreviewed" &&
            valBadge?.dataset.validationState === "pass"
          );
        }, 8000);
        const rev3Lua = document.querySelector("#lua-code-box")?.value || "";
        const rev3SpecText = document.querySelector("#spec-editor")?.value || "";

        // 6. Edit Lua, verify review stays unchecked, then approve review and save edited revision (rev-0004)
        const reviewBox = document.querySelector("#human-review-checkbox");
        reviewBox.checked = true;
        reviewBox.dispatchEvent(new Event("change", { bubbles: true }));
        setField("#lua-code-box", rev3Lua + "\\n-- Human-reviewed smoke test edit\\n");
        const reviewInvalidatedOnEdit = reviewBox.checked === false;

        reviewBox.checked = true;
        reviewBox.dispatchEvent(new Event("change", { bubbles: true }));
        document.querySelector("#save-edits-btn").click();
        const rev4SavedApproved = await waitFor(() => {
          const count = document.querySelectorAll("#revisions-list [data-revision-id]").length;
          const badge = document.querySelector("#review-status-badge");
          const valBadge = document.querySelector("#validation-overall-badge");
          return (
            count === 4 &&
            badge?.dataset.reviewState === "approved" &&
            valBadge?.dataset.validationState === "pass"
          );
        }, 8000);

        // 7. Milestone 9: Scan fixture log on rev-0004 (Lua runtime error), record fail on Save File 2
        document.querySelector('[data-tab="logs"]').click();
        const saveSlotOptions = Array.from(
          document.querySelectorAll("#log-save-slot-select option"),
        ).map((opt) => opt.value);

        document.querySelector("#scan-log-scenario-btn").click();
        const rev4LogScannedFail = await waitFor(() => {
          const pill = document.querySelector("#log-parsed-status");
          const errBox = document.querySelector("#log-truncated-error");
          return Boolean(
            pill?.dataset.scenarioStatus === "fail" &&
            errBox &&
            !errBox.hidden &&
            errBox.textContent.includes("attempt to index a nil value"),
          );
        }, 6000);
        const rev4LogBadgeText = document.querySelector("#log-revision-badge")?.textContent?.trim() || "";
        const rev4GameVersion = document.querySelector("#log-game-version")?.textContent?.trim() || "";
        const rev4RgonVersion = document.querySelector("#log-repentogon-version")?.textContent?.trim() || "";
        const rev4TruncatedErrorText = document.querySelector("#log-truncated-error")?.textContent || "";

        setField("#log-observed-result", "Smoke test rev-0004 reproduced nil room Lua error on Save File 2.");
        document.querySelector("#record-scenario-btn").click();
        const rev4FailRecorded = await waitFor(
          () => document.querySelectorAll("#log-saved-results-list .log-saved-item").length === 1,
        );

        // Select historical rev-0003 and verify its unedited Lua + unreviewed badge are restored
        // AND rev-0004's error does NOT appear on rev-0003; scan & record pass on Save File 3
        const rev3Btn = document.querySelector('#revisions-list [data-revision-id="rev-0003"]');
        if (rev3Btn) rev3Btn.click();
        const rev3Restored = await waitFor(() => {
          const badge = document.querySelector("#review-status-badge");
          const luaNow = document.querySelector("#lua-code-box")?.value || "";
          const logBadge = document.querySelector("#log-revision-badge")?.textContent || "";
          const errBox = document.querySelector("#log-truncated-error");
          return (
            badge?.dataset.reviewState === "unreviewed" &&
            !luaNow.includes("Human-reviewed smoke test edit") &&
            logBadge.includes("rev-0003") &&
            Boolean(errBox && errBox.hidden)
          );
        });

        document.querySelector("#scan-log-scenario-btn").click();
        const rev3LogScannedPass = await waitFor(() => {
          const pill = document.querySelector("#log-parsed-status");
          const errBox = document.querySelector("#log-truncated-error");
          return Boolean(
            pill?.dataset.scenarioStatus === "pass" &&
            errBox &&
            errBox.hidden,
          );
        }, 6000);

        const slotSelect = document.querySelector("#log-save-slot-select");
        if (slotSelect) {
          slotSelect.value = "3";
          slotSelect.dispatchEvent(new Event("change", { bubbles: true }));
        }
        setField("#log-observed-result", "Smoke test rev-0003 verified pass on Save File 3.");
        document.querySelector("#record-scenario-btn").click();
        const rev3PassRecorded = await waitFor(
          () => document.querySelectorAll("#log-saved-results-list .log-saved-item").length === 1,
        );

        return {
          title: document.title,
          hasRoot: Boolean(root),
          hasStatusBar: Boolean(statusBar),
          hasActionsBar: Boolean(actionsBar),
          panes,
          badges,
          actions,
          initialEmptyVisible,
          rev1Saved,
          rev2Saved,
          historicalShown,
          rev1NotesRestored,
          validationPassed,
          validationCheckCount,
          validationBadgeText,
          luaPreviewHasEmberCharm: luaPreviewText.includes("ember_charm"),
          iconPreviewRendered: Boolean(iconPreviewImg && iconPreviewImg.src.startsWith("data:image/png;base64,")),
          reloadGuidanceLoaded,
          reloadCommandText,
          saveSafetyText,
          defaultArtBackend,
          artGenerated,
          generatedIconRendered: Boolean(generatedIconImg && generatedIconImg.src.startsWith("data:image/png;base64,")),
          generatedTearRendered: Boolean(generatedTearImg && generatedTearImg.src.startsWith("data:image/png;base64,")),
          artTearSummaryText,
          defaultAuthorMode,
          rev3Authored,
          rev3HasSpecJson: rev3SpecText.includes('"itemId"'),
          reviewInvalidatedOnEdit,
          rev4SavedApproved,
          rev3Restored,
          saveSlotOptions,
          rev4LogScannedFail,
          rev4LogBadgeText,
          rev4GameVersion,
          rev4RgonVersion,
          rev4TruncatedErrorLength: rev4TruncatedErrorText.length,
          rev4TruncatedHasRev4: rev4TruncatedErrorText.includes("rev-0004"),
          rev4TruncatedBounded: rev4TruncatedErrorText.length > 0 && rev4TruncatedErrorText.length <= 1200,
          rev4FailRecorded,
          rev3LogScannedPass,
          rev3PassRecorded,
          rendererErrors: Array.isArray(window.__workbenchErrors) ? window.__workbenchErrors : [],
        };
      })();
    `);

    await new Promise((resolve, reject) => {
      win.webContents.once("did-finish-load", resolve);
      win.webContents.once("did-fail-load", (_event, errorCode, errorDescription) => {
        reject(new Error(`did-fail-load on reload (${errorCode}): ${errorDescription}`));
      });
      win.webContents.reload();
    });

    const reloadReady = await waitForWorkbenchReady(win);
    const afterReload = await win.webContents.executeJavaScript(`
      (async () => {
        const draftButtons = Array.from(document.querySelectorAll("#drafts-list .draft-item"));
        if (draftButtons[0]) draftButtons[0].click();
        const deadline = Date.now() + 6000;
        while (Date.now() < deadline) {
          const revCount = document.querySelectorAll("#revisions-list [data-revision-id]").length;
          const badge = document.querySelector("#review-status-badge");
          const savedScenarios = document.querySelectorAll("#log-saved-results-list .log-saved-item").length;
          if (revCount === 4 && badge?.dataset.reviewState === "approved" && savedScenarios === 1) break;
          await new Promise((r) => setTimeout(r, 40));
        }
        const savedItem = document.querySelector("#log-saved-results-list .log-saved-item");
        return {
          draftCount: draftButtons.length,
          revisionIds: Array.from(
            document.querySelectorAll("#revisions-list [data-revision-id]"),
          ).map((el) => el.dataset.revisionId),
          loadedTitle: document.querySelector("#draft-title").value,
          loadedReviewState: document.querySelector("#review-status-badge")?.dataset.reviewState || "",
          loadedLuaHasReviewEdit: (document.querySelector("#lua-code-box")?.value || "").includes(
            "Human-reviewed smoke test edit",
          ),
          restoredScenarioCount: document.querySelectorAll("#log-saved-results-list .log-saved-item").length,
          restoredScenarioStatus: savedItem?.dataset.scenarioStatus || "",
          restoredScenarioRevision: savedItem?.dataset.revisionId || "",
          restoredScenarioSlot: savedItem?.dataset.saveSlot || "",
          rendererErrors: Array.isArray(window.__workbenchErrors) ? window.__workbenchErrors : [],
        };
      })();
    `);

    const failures = [];
    if (loadFailed) failures.push(loadFailed);
    if (processGone) failures.push(processGone);
    if (consoleErrors.length > 0) failures.push(`console errors: ${consoleErrors.join(" | ")}`);
    if (inspection.rendererErrors.length > 0) {
      failures.push(`renderer errors: ${inspection.rendererErrors.join(" | ")}`);
    }
    if (afterReload.rendererErrors.length > 0) {
      failures.push(`post-reload renderer errors: ${afterReload.rendererErrors.join(" | ")}`);
    }
    if (!inspection.hasRoot) failures.push("missing #workbench-root");
    if (!inspection.hasStatusBar) failures.push("missing #status-bar");
    if (!initialReady.statusLoaded) failures.push("status bar never finished loading initial status");
    if (!initialReady.draftsLoaded) failures.push("drafts pane never finished initial load");
    if (!inspection.hasActionsBar) failures.push("missing #actions-bar");
    if (!inspection.initialEmptyVisible) failures.push("expected empty state on fresh smoke store");
    if (!inspection.rev1Saved) failures.push("failed to save revision 1 via IPC");
    if (!inspection.rev2Saved) failures.push("failed to save revision 2 via IPC");
    if (!inspection.historicalShown) failures.push("historical revision banner did not activate");
    if (inspection.rev1NotesRestored !== "Smoke test rev 1") {
      failures.push(`expected rev-0001 notes restored, got "${inspection.rev1NotesRestored}"`);
    }
    if (!reloadReady.draftsLoaded) failures.push("drafts failed to load after refresh");
    if (afterReload.draftCount !== 1) {
      failures.push(`expected 1 persisted draft after refresh, got ${afterReload.draftCount}`);
    }
    if (afterReload.revisionIds.length !== 4) {
      failures.push(`expected 4 persisted revisions after refresh, got ${afterReload.revisionIds.length}`);
    }
    if (afterReload.loadedTitle !== "Smoke Wall Breaker") {
      failures.push(`expected persisted title after refresh, got "${afterReload.loadedTitle}"`);
    }
    if (afterReload.loadedReviewState !== "approved") {
      failures.push(`expected latest revision reviewState "approved" after refresh, got "${afterReload.loadedReviewState}"`);
    }
    if (!afterReload.loadedLuaHasReviewEdit) {
      failures.push("expected latest revision Lua edit to persist after refresh");
    }

    for (const enabledAction of [
      "save-draft",
      "generate",
      "validate",
      "sync",
      "reload",
      "launch",
      "open-log",
    ]) {
      const btn = inspection.actions.find((a) => a.action === enabledAction);
      if (!btn || btn.disabled) {
        failures.push(`Action "${enabledAction}" must be enabled in Milestone 7`);
      }
    }
    if (!inspection.validationPassed) {
      failures.push("Offline validation of sample package ember-charm did not reach pass state");
    }
    if (inspection.validationCheckCount < 7) {
      failures.push(`Expected >= 7 validation checks rendered, got ${inspection.validationCheckCount}`);
    }
    if (!inspection.luaPreviewHasEmberCharm) {
      failures.push("Sample package Lua preview did not render ember_charm");
    }
    if (!inspection.iconPreviewRendered) {
      failures.push("Sample package icon preview did not render data URL image");
    }
    if (!inspection.reloadGuidanceLoaded) {
      failures.push("Reload guidance did not render luamod command");
    }
    if (!/Save File 2 or 3/i.test(inspection.saveSafetyText)) {
      failures.push("Session guidance missing Save File 2 or 3 safety reminder");
    }
    if (inspection.defaultArtBackend !== "placeholder") {
      failures.push(`Expected default art backend "placeholder", got "${inspection.defaultArtBackend}"`);
    }
    if (inspection.defaultAuthorMode !== "template") {
      failures.push(`Expected default author mode "template", got "${inspection.defaultAuthorMode}"`);
    }
    if (!inspection.artGenerated) {
      failures.push("Offline placeholder art generation did not reach ready state");
    }
    if (!inspection.generatedIconRendered) {
      failures.push("Generated 32x32 icon preview did not render");
    }
    if (!inspection.generatedTearRendered) {
      failures.push("Generated 256x64 regular-tear atlas preview did not render");
    }
    if (!inspection.artTearSummaryText.includes("RegularTear1") || !inspection.artTearSummaryText.includes("RegularTear13")) {
      failures.push("Art tear summary missing RegularTear1–RegularTear13 info");
    }
    if (!inspection.rev3Authored) {
      failures.push("Offline template item authoring did not create validated rev-0003");
    }
    if (!inspection.rev3HasSpecJson) {
      failures.push("Authored revision spec JSON editor did not populate");
    }
    if (!inspection.reviewInvalidatedOnEdit) {
      failures.push("Editing Lua did not invalidate human review checkbox");
    }
    if (!inspection.rev4SavedApproved) {
      failures.push("Saving human-reviewed Lua edit did not create approved rev-0004");
    }
    if (!inspection.rev3Restored) {
      failures.push("Selecting historical rev-0003 did not restore unedited Lua & unreviewed badge");
    }
    if (
      !Array.isArray(inspection.saveSlotOptions) ||
      inspection.saveSlotOptions.join(",") !== "2,3"
    ) {
      failures.push(
        `Log scenario save slot options must strictly be 2,3 (got ${JSON.stringify(inspection.saveSlotOptions)})`,
      );
    }
    if (!inspection.rev4LogScannedFail) {
      failures.push("Scanning fixture log on rev-0004 did not report fail with Lua error");
    }
    if (!inspection.rev4LogBadgeText.includes("rev-0004")) {
      failures.push(`Expected log revision badge to bind rev-0004, got "${inspection.rev4LogBadgeText}"`);
    }
    if (!inspection.rev4GameVersion.includes("Repentance+")) {
      failures.push(`Expected detected game version on rev-0004, got "${inspection.rev4GameVersion}"`);
    }
    if (inspection.rev4RgonVersion !== "v1.1.3") {
      failures.push(`Expected detected REPENTOGON version "v1.1.3", got "${inspection.rev4RgonVersion}"`);
    }
    if (!inspection.rev4TruncatedHasRev4 || !inspection.rev4TruncatedBounded) {
      failures.push("Truncated game error on rev-0004 was missing revision binding or exceeded bounds");
    }
    if (!inspection.rev4FailRecorded) {
      failures.push("Failed to record fail scenario result on rev-0004");
    }
    if (!inspection.rev3LogScannedPass) {
      failures.push("Scanning fixture log on rev-0003 did not report pass without rev-0004 error");
    }
    if (!inspection.rev3PassRecorded) {
      failures.push("Failed to record pass scenario result on rev-0003");
    }
    if (
      afterReload.restoredScenarioCount !== 1 ||
      afterReload.restoredScenarioStatus !== "fail" ||
      afterReload.restoredScenarioRevision !== "rev-0004" ||
      afterReload.restoredScenarioSlot !== "2"
    ) {
      failures.push(
        `Expected persisted rev-0004 fail scenario on Save File 2 after reload, got ${JSON.stringify({
          count: afterReload.restoredScenarioCount,
          status: afterReload.restoredScenarioStatus,
          revision: afterReload.restoredScenarioRevision,
          slot: afterReload.restoredScenarioSlot,
        })}`,
      );
    }

    for (const pane of inspection.panes) {
      if (!pane.present) failures.push(`missing pane: ${pane.name}`);
    }
    for (const badge of inspection.badges) {
      if (!badge.present || !badge.text) failures.push(`missing or empty status badge: ${badge.name}`);
    }

    if (failures.length > 0) {
      console.error(`Smoke test failed: ${failures.join("; ")}`);
      cleanupSmokeTempDir();
      app.exit(1);
      return;
    }

    console.log(
      JSON.stringify({
        smokeTest: "ok",
        title: inspection.title,
        badges: inspection.badges.map((badge) => ({
          name: badge.name,
          state: badge.state,
          text: badge.text,
        })),
        actions: inspection.actions.map((action) => action.label),
        draftPersistence: {
          draftCount: afterReload.draftCount,
          revisions: afterReload.revisionIds,
          preservedAcrossReload: true,
        },
        offlineValidation: {
          samplePackage: "ember_charm",
          passed: inspection.validationPassed,
          badge: inspection.validationBadgeText,
          checkCount: inspection.validationCheckCount,
          iconPreviewRendered: inspection.iconPreviewRendered,
        },
        sessionGuidance: {
          reloadCommand: inspection.reloadCommandText,
          saveSafetyPresent: /Save File 2 or 3/i.test(inspection.saveSafetyText),
        },
        artGeneration: {
          defaultBackend: inspection.defaultArtBackend,
          generated: inspection.artGenerated,
          iconRendered: inspection.generatedIconRendered,
          tearAtlasRendered: inspection.generatedTearRendered,
          summary: inspection.artTearSummaryText,
        },
        authoringAndReview: {
          defaultAuthorMode: inspection.defaultAuthorMode,
          rev3Authored: inspection.rev3Authored,
          reviewInvalidatedOnEdit: inspection.reviewInvalidatedOnEdit,
          rev4SavedApproved: inspection.rev4SavedApproved,
          rev3Restored: inspection.rev3Restored,
          persistedReviewState: afterReload.loadedReviewState,
        },
        logScenarios: {
          saveSlotOptions: inspection.saveSlotOptions,
          rev4LogScannedFail: inspection.rev4LogScannedFail,
          rev4TruncatedErrorLength: inspection.rev4TruncatedErrorLength,
          rev4FailRecorded: inspection.rev4FailRecorded,
          rev3LogScannedPass: inspection.rev3LogScannedPass,
          rev3PassRecorded: inspection.rev3PassRecorded,
          restoredAfterReload: {
            revision: afterReload.restoredScenarioRevision,
            status: afterReload.restoredScenarioStatus,
            saveSlot: afterReload.restoredScenarioSlot,
          },
        },
      }),
    );
    cleanupSmokeTempDir();
    app.exit(0);
  } catch (error) {
    console.error(`Smoke test failed: ${error?.message || String(error)}`);
    cleanupSmokeTempDir();
    app.exit(1);
  } finally {
    clearTimeout(timeoutHandle);
    if (!win.isDestroyed()) win.destroy();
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
            dataUrl: result.tear.dataUrl,
            defaultAnimation: "RegularTear6",
            variantCount: result.tear.variants.length,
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
  } else if (isSmokeTest && smokeFixtureLogPath) {
    targetLogPath = smokeFixtureLogPath;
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
