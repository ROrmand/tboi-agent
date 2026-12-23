import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  collectWorkbenchStatus,
  defaultProbeBridge,
  defaultProbeIsaac,
  parseTasklistCsv,
} from "./status.mjs";
import { createWorkbenchStore } from "../bridge/workbench-store.mjs";
import {
  describeRevisionView,
  formatLogScenarioSummary,
  formatReviewSummary,
  formatStatusSnapshot,
  formatValidationSummary,
  mountWorkbench,
  stripIpcErrorPrefix,
} from "../workbench/app.mjs";
import {
  createScenarioStore,
  inspectIsaacLogScenario,
} from "../bridge/log-scenarios.mjs";

const rootDir = path.resolve(import.meta.dirname, "..");

test("collectWorkbenchStatus distinguishes app, bridge, isaac, and sync when closed/stopped", async () => {
  const status = await collectWorkbenchStatus({
    appVersion: "0.1.0-beta.1",
    nodeVersion: "24.19.0",
    electronVersion: "45.8.2",
    bridgePort: 3000,
    now: () => "2026-12-20T12:00:00.000Z",
    probeBridge: async ({ port }) => ({
      state: "stopped",
      port,
      message: `Bridge is not listening on 127.0.0.1:${port}.`,
    }),
    probeIsaac: async () => ({
      state: "closed",
      isaacRunning: false,
      launcherRunning: false,
      pids: [],
      message: "Isaac and REPENTOGON launcher are closed.",
    }),
  });

  assert.equal(status.app.state, "ready");
  assert.equal(status.app.version, "0.1.0-beta.1");
  assert.equal(status.app.nodeVersion, "24.19.0");
  assert.equal(status.app.electronVersion, "45.8.2");

  assert.equal(status.bridge.state, "stopped");
  assert.equal(status.bridge.port, 3000);

  assert.equal(status.isaac.state, "closed");
  assert.equal(status.isaac.isaacRunning, false);
  assert.equal(status.isaac.launcherRunning, false);
  assert.deepEqual(status.isaac.pids, []);

  assert.equal(status.sync.state, "idle");
  assert.equal(status.sync.reloadAction, "none");
  assert.equal(status.checkedAt, "2026-12-20T12:00:00.000Z");
});

test("collectWorkbenchStatus reports bridge running, isaac running, and reload/restart actions", async () => {
  const luaOnlyStatus = await collectWorkbenchStatus({
    bridgePort: 3010,
    probeBridge: async ({ port }) => ({
      state: "running",
      port,
      message: `Bridge healthy on 127.0.0.1:${port}.`,
    }),
    probeIsaac: async () => ({
      state: "running",
      isaacRunning: true,
      launcherRunning: true,
      pids: [4242, 4243],
      message: "Isaac is running (PID 4242) (REPENTOGON launcher also open).",
    }),
    probeSync: async () => ({
      state: "lua-only",
      reloadAction: "luamod",
      message: "Lua changed; run luamod to reload.",
    }),
  });

  assert.equal(luaOnlyStatus.bridge.state, "running");
  assert.equal(luaOnlyStatus.bridge.port, 3010);
  assert.equal(luaOnlyStatus.isaac.state, "running");
  assert.equal(luaOnlyStatus.isaac.isaacRunning, true);
  assert.equal(luaOnlyStatus.isaac.launcherRunning, true);
  assert.deepEqual(luaOnlyStatus.isaac.pids, [4242, 4243]);
  assert.equal(luaOnlyStatus.sync.state, "lua-only");
  assert.equal(luaOnlyStatus.sync.reloadAction, "luamod");

  const restartStatus = await collectWorkbenchStatus({
    probeBridge: async ({ port }) => ({ state: "running", port, message: "ok" }),
    probeIsaac: async () => ({
      state: "running",
      isaacRunning: true,
      launcherRunning: false,
      pids: [9001],
      message: "Isaac running",
    }),
    probeSync: async () => ({
      state: "restart-required",
      reloadAction: "restart",
      message: "items.xml changed; restart Isaac.",
    }),
  });

  assert.equal(restartStatus.sync.state, "restart-required");
  assert.equal(restartStatus.sync.reloadAction, "restart");
});

test("collectWorkbenchStatus isolates errors when bridge, isaac, or sync probes throw", async () => {
  const bridgeFailed = await collectWorkbenchStatus({
    bridgePort: 3000,
    probeBridge: async () => {
      throw new Error("socket failure");
    },
    probeIsaac: async () => ({
      state: "closed",
      isaacRunning: false,
      launcherRunning: false,
      pids: [],
      message: "Isaac is closed.",
    }),
  });

  assert.equal(bridgeFailed.app.state, "ready");
  assert.equal(bridgeFailed.bridge.state, "error");
  assert.match(bridgeFailed.bridge.message, /socket failure/);
  assert.equal(bridgeFailed.isaac.state, "closed");
  assert.equal(bridgeFailed.sync.state, "idle");

  const isaacFailed = await collectWorkbenchStatus({
    probeBridge: async ({ port }) => ({
      state: "stopped",
      port,
      message: "Bridge stopped.",
    }),
    probeIsaac: async () => {
      throw new Error("tasklist failed");
    },
    probeSync: async () => {
      throw new Error("sync probe crashed");
    },
  });

  assert.equal(isaacFailed.app.state, "ready");
  assert.equal(isaacFailed.bridge.state, "stopped");
  assert.equal(isaacFailed.isaac.state, "error");
  assert.equal(isaacFailed.isaac.isaacRunning, false);
  assert.match(isaacFailed.isaac.message, /tasklist failed/);
  assert.equal(isaacFailed.sync.state, "error");
  assert.equal(isaacFailed.sync.reloadAction, "none");
  assert.match(isaacFailed.sync.message, /sync probe crashed/);
});

test("parseTasklistCsv and defaultProbeIsaac classify Isaac and REPENTOGON launcher processes", async () => {
  const emptyParsed = parseTasklistCsv(
    "INFO: No tasks are running which match the specified criteria.\r\n",
  );
  assert.equal(emptyParsed.isaacRunning, false);
  assert.equal(emptyParsed.launcherRunning, false);
  assert.deepEqual(emptyParsed.pids, []);

  const launcherOnlyCsv = [
    '"explorer.exe","1120","Console","1","80,000 K"',
    '"REPENTOGONLauncher.exe","5510","Console","1","45,120 K"',
  ].join("\r\n");

  const launcherOnly = await defaultProbeIsaac({
    platform: "win32",
    exec: async () => ({ stdout: launcherOnlyCsv }),
  });
  assert.equal(launcherOnly.state, "closed");
  assert.equal(launcherOnly.isaacRunning, false);
  assert.equal(launcherOnly.launcherRunning, true);
  assert.deepEqual(launcherOnly.pids, [5510]);

  const runningCsv = [
    '"isaac-ng.exe","8844","Console","1","612,000 K"',
    '"REPENTOGONLauncher.exe","5510","Console","1","45,120 K"',
  ].join("\r\n");

  const running = await defaultProbeIsaac({
    platform: "win32",
    exec: async () => ({ stdout: runningCsv }),
  });
  assert.equal(running.state, "running");
  assert.equal(running.isaacRunning, true);
  assert.equal(running.launcherRunning, true);
  assert.deepEqual(running.pids, [8844, 5510]);
});

test("defaultProbeBridge distinguishes running bridge, non-bridge HTTP service, and stopped port", async () => {
  let mode = "bridge";
  const server = createServer((req, res) => {
    if (req.url === "/health" && mode === "bridge") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok", service: "nebius-isaac-bridge" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok", service: "other-service" }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const healthy = await defaultProbeBridge({ host: "127.0.0.1", port, timeoutMs: 1000 });
    assert.equal(healthy.state, "running");
    assert.equal(healthy.port, port);

    mode = "other";
    const nonBridge = await defaultProbeBridge({ host: "127.0.0.1", port, timeoutMs: 1000 });
    assert.equal(nonBridge.state, "error");
    assert.match(nonBridge.message, /non-bridge/i);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  const stopped = await defaultProbeBridge({ host: "127.0.0.1", port, timeoutMs: 1000 });
  assert.equal(stopped.state, "stopped");
  assert.equal(stopped.port, port);
});

test("renderer HTML, preload script, and status view-model expose required Milestone 1 contract", async () => {
  const [html, preload] = await Promise.all([
    readFile(path.join(rootDir, "workbench", "index.html"), "utf8"),
    readFile(path.join(rootDir, "desktop", "preload.cjs"), "utf8"),
  ]);

  assert.match(html, /id="workbench-root"/);
  assert.match(html, /id="status-bar"/);
  assert.match(html, /id="actions-bar"/);
  assert.match(html, /data-pane="drafts"/);
  assert.match(html, /data-pane="editor"/);
  assert.match(html, /data-pane="preview"/);
  for (const badge of ["app", "bridge", "isaac", "sync", "reload"]) {
    assert.match(html, new RegExp(`data-status-badge="${badge}"`));
  }
  for (const action of [
    "Save draft",
    "Generate",
    "Validate",
    "Sync",
    "Reload",
    "Launch",
    "Open log",
  ]) {
    assert.ok(html.includes(action), `Missing action button: ${action}`);
  }

  assert.match(preload, /contextBridge\.exposeInMainWorld\("workbenchApi"/);
  assert.match(preload, /ipcRenderer\.invoke\("workbench:get-status"/);

  const formattedOk = formatStatusSnapshot({
    app: { state: "ready", version: "0.1.0-beta.1", nodeVersion: "24.19.0", electronVersion: "45.8.2" },
    bridge: { state: "stopped", port: 3000, message: "Bridge stopped." },
    isaac: { state: "closed", isaacRunning: false, launcherRunning: false, pids: [], message: "Isaac closed." },
    sync: { state: "idle", reloadAction: "none", message: "Idle." },
    checkedAt: "2026-12-20T12:00:00.000Z",
  });
  assert.equal(formattedOk.badges.app.tone, "ok");
  assert.equal(formattedOk.badges.bridge.tone, "neutral");
  assert.equal(formattedOk.badges.isaac.tone, "neutral");
  assert.equal(formattedOk.badges.sync.tone, "neutral");
  assert.equal(formattedOk.badges.reload.value, "No reload needed");
  assert.deepEqual(formattedOk.errors, []);

  const formattedErr = formatStatusSnapshot(null, "IPC disconnected");
  assert.equal(formattedErr.badges.app.tone, "error");
  assert.deepEqual(formattedErr.errors, ["IPC disconnected"]);
});

function createMockElement(tagName = "div") {
  const listeners = new Map();
  const classes = new Set();
  const attributes = new Map();
  const el = {
    tagName: tagName.toUpperCase(),
    value: "",
    textContent: "",
    title: "",
    hidden: false,
    disabled: false,
    dataset: {},
    children: [],
    className: "",
    classList: {
      toggle(name, force) {
        if (force === undefined) {
          if (classes.has(name)) classes.delete(name);
          else classes.add(name);
        } else if (force) {
          classes.add(name);
        } else {
          classes.delete(name);
        }
      },
      contains(name) {
        return classes.has(name);
      },
    },
    setAttribute(name, val) {
      attributes.set(name, String(val));
    },
    getAttribute(name) {
      return attributes.get(name) ?? null;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent(type) {
      for (const fn of listeners.get(type) || []) {
        fn({ target: el });
      }
    },
    click() {
      el.dispatchEvent("click");
    },
    focus() {},
    appendChild(child) {
      el.children.push(child);
      return child;
    },
    replaceChildren(...nodes) {
      el.children = [...nodes];
    },
    querySelector(selector) {
      if (selector === ".status-value") return el._statusValue || null;
      return null;
    },
  };
  return el;
}

function createMockWorkbenchDocument() {
  const byId = new Map();
  const ids = [
    "status-bar",
    "status-error-banner",
    "draft-error-banner",
    "status-checked-at",
    "refresh-status-btn",
    "save-draft-btn",
    "drafts-count",
    "new-draft-btn",
    "empty-new-draft-btn",
    "drafts-loading",
    "drafts-error",
    "drafts-error-message",
    "drafts-empty",
    "drafts-list",
    "drafts-retry-btn",
    "revisions-section",
    "revisions-count",
    "selected-draft-id",
    "revisions-list",
    "editor-revision-pill",
    "revision-banner",
    "revision-banner-text",
    "dirty-indicator",
    "jump-latest-btn",
    "draft-title",
    "draft-prompt",
    "draft-refinement",
    "draft-notes",
    "card-title",
    "card-description",
    "card-quality-badge",
    "card-type-badge",
    "card-refinement-preview",
    "card-notes-preview",
    "xml-summary-box",
    "validate-btn",
    "validation-overall-badge",
    "validation-package-meta",
    "pipeline-validation-state",
    "validation-checks-list",
    "validation-errors-box",
    "package-preview-bar",
    "package-preview-label",
    "package-preview-badge",
    "preview-icon-stage",
    "preview-tear-stage",
    "lua-code-box",
    "scenario-content",
    "sync-btn",
    "reload-btn",
    "launch-btn",
    "open-log-btn",
    "session-feedback-panel",
    "session-feedback-title",
    "session-feedback-badge",
    "session-feedback-message",
    "reload-command-box",
    "reload-command-text",
    "copy-reload-cmd-btn",
    "session-steps-list",
    "session-files-list",
    "session-save-safety",
    "draft-custom-tears",
    "art-backend-select",
    "generate-art-btn",
    "pipeline-art-state",
    "art-preview-panel",
    "art-status-badge",
    "art-status-message",
    "art-tear-summary",
    "preview-icon-meta",
    "preview-tear-meta",
    "generate-btn",
    "author-mode-select",
    "review-status-badge",
    "review-status-note",
    "human-review-checkbox",
    "save-edits-btn",
    "spec-editor",
    "pipeline-spec-state",
    "pipeline-lua-state",
    "log-scenario-panel",
    "log-revision-badge",
    "log-parsed-status",
    "scan-log-scenario-btn",
    "log-game-version",
    "log-repentogon-version",
    "log-scan-message",
    "log-truncated-error",
    "log-events-list",
    "log-save-slot-select",
    "log-status-select",
    "log-observed-result",
    "record-scenario-btn",
    "log-form-error",
    "log-saved-count",
    "log-saved-empty",
    "log-saved-results-list",
  ];
  for (const id of ids) {
    byId.set(id, createMockElement());
  }

  const draftsPane = createMockElement("section");
  const statusBadges = new Map();
  for (const name of ["app", "bridge", "isaac", "sync", "reload"]) {
    const badge = createMockElement("div");
    badge._statusValue = createMockElement("span");
    statusBadges.set(name, badge);
  }

  const qualityButtons = [0, 1, 2, 3, 4].map((q) => {
    const btn = createMockElement("button");
    btn.dataset.quality = String(q);
    return btn;
  });
  const itemTypeButtons = ["passive", "active"].map((itemType) => {
    const btn = createMockElement("button");
    btn.dataset.itemType = itemType;
    return btn;
  });
  const tabButtons = ["spec", "lua", "xml", "scenario", "logs"].map((tab) => {
    const btn = createMockElement("button");
    btn.dataset.tab = tab;
    return btn;
  });
  const tabPanels = ["spec", "lua", "xml", "scenario", "logs"].map((tab) => {
    const panel = createMockElement("div");
    panel.dataset.tabPanel = tab;
    return panel;
  });

  return {
    byId,
    draftsPane,
    qualityButtons,
    itemTypeButtons,
    createElement(tagName) {
      return createMockElement(tagName);
    },
    querySelector(selector) {
      if (selector.startsWith("#")) return byId.get(selector.slice(1)) || null;
      if (selector === '[data-pane="drafts"]') return draftsPane;
      if (selector === '[data-action="save-draft"]') return byId.get("save-draft-btn");
      if (selector === '[data-action="generate"]') return byId.get("generate-btn");
      if (selector === '[data-action="validate"]') return byId.get("validate-btn");
      if (selector === '[data-action="sync"]') return byId.get("sync-btn");
      if (selector === '[data-action="reload"]') return byId.get("reload-btn");
      if (selector === '[data-action="launch"]') return byId.get("launch-btn");
      if (selector === '[data-action="open-log"]') return byId.get("open-log-btn");
      if (selector === '[data-action="generate-art"]') return byId.get("generate-art-btn");
      if (selector === '[data-action="save-edits"]') return byId.get("save-edits-btn");
      if (selector === '[data-action="scan-log"]') return byId.get("scan-log-scenario-btn");
      if (selector === '[data-action="record-scenario"]') return byId.get("record-scenario-btn");
      const badgeMatch = selector.match(/^\[data-status-badge="([^"]+)"\]$/);
      if (badgeMatch) return statusBadges.get(badgeMatch[1]) || null;
      return null;
    },
    querySelectorAll(selector) {
      if (selector === "[data-quality]") return qualityButtons;
      if (selector === "[data-item-type]") return itemTypeButtons;
      if (selector === "[data-tab]") return tabButtons;
      if (selector === "[data-tab-panel]") return tabPanels;
      return [];
    },
  };
}

test("preload script and renderer HTML expose Milestone 2 persistent draft contract", async () => {
  const [html, preload] = await Promise.all([
    readFile(path.join(rootDir, "workbench", "index.html"), "utf8"),
    readFile(path.join(rootDir, "desktop", "preload.cjs"), "utf8"),
  ]);

  for (const ipcChannel of [
    "workbench:get-status",
    "workbench:list-drafts",
    "workbench:get-draft",
    "workbench:create-draft",
    "workbench:save-revision",
    "workbench:validate-package",
    "workbench:inspect-package",
    "workbench:sync-package",
    "workbench:reload-guidance",
    "workbench:launch-repentogon",
    "workbench:open-log",
    "workbench:generate-art",
    "workbench:author-item",
    "workbench:save-authored-edits",
    "workbench:inspect-log-scenario",
    "workbench:record-scenario-result",
  ]) {
    assert.ok(
      preload.includes(`ipcRenderer.invoke("${ipcChannel}"`),
      `Missing IPC channel in preload: ${ipcChannel}`,
    );
  }

  for (const selectorId of [
    "draft-title",
    "draft-prompt",
    "draft-refinement",
    "draft-notes",
    "new-draft-btn",
    "revisions-section",
    "revisions-list",
    "revision-banner",
    "draft-error-banner",
    "generate-btn",
    "author-mode-select",
    "review-status-badge",
    "review-status-note",
    "human-review-checkbox",
    "save-edits-btn",
    "spec-editor",
    "validate-btn",
    "validation-overall-badge",
    "validation-checks-list",
    "validation-errors-box",
    "lua-code-box",
    "scenario-content",
    "sync-btn",
    "reload-btn",
    "launch-btn",
    "open-log-btn",
    "session-feedback-panel",
    "reload-command-box",
    "reload-command-text",
    "copy-reload-cmd-btn",
    "session-save-safety",
    "log-scenario-panel",
    "log-revision-badge",
    "log-parsed-status",
    "scan-log-scenario-btn",
    "log-truncated-error",
    "log-save-slot-select",
    "log-status-select",
    "log-observed-result",
    "record-scenario-btn",
    "log-saved-results-list",
  ]) {
    assert.match(html, new RegExp(`id="${selectorId}"`));
  }

  // Save slot selector must strictly offer Save File 2 and 3 only (never Save File 1).
  const slotSelectMatch = html.match(/<select id="log-save-slot-select"[\s\S]*?<\/select>/);
  assert.ok(slotSelectMatch, "Missing #log-save-slot-select");
  assert.match(slotSelectMatch[0], /value="2"/);
  assert.match(slotSelectMatch[0], /value="3"/);
  assert.doesNotMatch(slotSelectMatch[0], /value="1"/);

  // All 7 top-bar actions must be enabled in Milestone 7.
  for (const enabledAction of [
    "save-draft",
    "generate",
    "validate",
    "sync",
    "reload",
    "launch",
    "open-log",
  ]) {
    const btnMatch = html.match(new RegExp(`<button[^>]*?data-action="${enabledAction}"[^>]*?>`));
    assert.ok(btnMatch, `Missing ${enabledAction} button`);
    assert.ok(!/\bdisabled\b/.test(btnMatch[0]), `${enabledAction} button should be enabled`);
  }

  assert.equal(
    stripIpcErrorPrefix(
      new Error("Error invoking remote method 'workbench:create-draft': WorkbenchStoreError: Invalid quality"),
    ),
    "Invalid quality",
  );
});

test("mountWorkbench persists drafts, navigates immutable revisions, survives remount, and surfaces IPC errors", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tboi-workbench-ui-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const store1 = createWorkbenchStore({ baseDir: dir });
  const stubStatus = {
    app: { state: "ready", version: "0.1.0-beta.1", nodeVersion: "24.0.0", electronVersion: "45.8.2" },
    bridge: { state: "stopped", port: 3000, message: "Bridge stopped." },
    isaac: { state: "closed", isaacRunning: false, launcherRunning: false, pids: [], message: "Isaac closed." },
    sync: { state: "idle", reloadAction: "none", message: "Idle." },
    checkedAt: "2026-12-20T22:00:00.000Z",
  };

  const makeApi = (store) => ({
    getStatus: async () => stubStatus,
    listDrafts: () => store.listDrafts(),
    getDraft: (draftId) => store.getDraft(draftId),
    createDraft: (input) => store.createDraft(input),
    saveRevision: (draftId, input) => store.saveRevision(draftId, input),
  });

  const doc1 = createMockWorkbenchDocument();
  const controller1 = mountWorkbench({ doc: doc1, api: makeApi(store1), pollIntervalMs: 0 });
  t.after(() => controller1.destroy());

  await controller1.loadDrafts();
  assert.equal(controller1.state.draftsStatus, "empty");
  assert.equal(doc1.byId.get("drafts-empty").hidden, false);

  // Fill fields and create rev-0001.
  doc1.byId.get("draft-title").value = "Bungee Cord";
  doc1.byId.get("draft-title").dispatchEvent("input");
  doc1.byId.get("draft-prompt").value = "Tethers Isaac to the door on room entry.";
  doc1.byId.get("draft-prompt").dispatchEvent("input");
  doc1.byId.get("draft-refinement").value = "Snaps back after 3 seconds if active pressed.";
  doc1.byId.get("draft-refinement").dispatchEvent("input");
  doc1.byId.get("draft-notes").value = "Rev 1 notes";
  doc1.byId.get("draft-notes").dispatchEvent("input");
  doc1.qualityButtons[4].click();
  doc1.itemTypeButtons[1].click();

  const saved1 = await controller1.saveCurrentDraft();
  assert.equal(saved1.revision.revisionId, "rev-0001");
  assert.equal(controller1.state.draftsStatus, "ready");
  assert.equal(controller1.state.revisions.length, 1);
  assert.equal(describeRevisionView(controller1.state).mode, "latest");

  // Save rev-0002.
  doc1.byId.get("draft-notes").value = "Rev 2 notes";
  doc1.byId.get("draft-notes").dispatchEvent("input");
  const saved2 = await controller1.saveCurrentDraft();
  assert.equal(saved2.revision.revisionId, "rev-0002");
  assert.equal(controller1.state.revisions.length, 2);

  // Inspect historical rev-0001 and verify banner + restore.
  controller1.selectRevision("rev-0001");
  const historicalView = describeRevisionView(controller1.state);
  assert.equal(historicalView.mode, "historical");
  assert.equal(historicalView.showJumpLatest, true);
  assert.equal(doc1.byId.get("draft-notes").value, "Rev 1 notes");
  assert.equal(doc1.byId.get("revision-banner").dataset.revisionMode, "historical");

  // Save rev-0003 while viewing rev-0001 -> parentRevisionId is rev-0001.
  doc1.byId.get("draft-notes").value = "Rev 3 branched from rev 1";
  doc1.byId.get("draft-notes").dispatchEvent("input");
  const saved3 = await controller1.saveCurrentDraft();
  assert.equal(saved3.revision.revisionId, "rev-0003");
  assert.equal(saved3.revision.parentRevisionId, "rev-0001");

  // Simulate full restart: brand new store + brand new renderer mount.
  const store2 = createWorkbenchStore({ baseDir: dir });
  const doc2 = createMockWorkbenchDocument();
  const controller2 = mountWorkbench({ doc: doc2, api: makeApi(store2), pollIntervalMs: 0 });
  t.after(() => controller2.destroy());

  await controller2.loadDrafts();
  assert.equal(controller2.state.draftsStatus, "ready");
  assert.equal(controller2.state.drafts.length, 1);

  await controller2.selectDraft(saved1.draft.draftId);
  assert.deepEqual(
    controller2.state.revisions.map((r) => r.revisionId),
    ["rev-0001", "rev-0002", "rev-0003"],
  );
  assert.equal(doc2.byId.get("draft-title").value, "Bungee Cord");
  assert.equal(doc2.byId.get("draft-notes").value, "Rev 3 branched from rev 1");

  // Inline error banner when IPC save fails.
  const docErr = createMockWorkbenchDocument();
  const controllerErr = mountWorkbench({
    doc: docErr,
    api: {
      getStatus: async () => stubStatus,
      listDrafts: async () => [],
      getDraft: async () => {
        throw new Error("getDraft failed");
      },
      createDraft: async () => {
        throw new Error("Error invoking remote method 'workbench:create-draft': WorkbenchStoreError: Disk full");
      },
      saveRevision: async () => {
        throw new Error("saveRevision failed");
      },
    },
    pollIntervalMs: 0,
  });
  t.after(() => controllerErr.destroy());

  await controllerErr.loadDrafts();
  const failedSave = await controllerErr.saveCurrentDraft();
  assert.equal(failedSave, null);
  assert.equal(docErr.byId.get("draft-error-banner").hidden, false);
  assert.match(docErr.byId.get("draft-error-banner").textContent, /Disk full/);
});

test("mountWorkbench renders offline validation pass/fail reports and package previews", async (t) => {
  const stubStatus = {
    app: { state: "ready", version: "0.1.0-beta.1", nodeVersion: "24.0.0", electronVersion: "45.8.2" },
    bridge: { state: "stopped", port: 3000, message: "Bridge stopped." },
    isaac: { state: "closed", isaacRunning: false, launcherRunning: false, pids: [], message: "Isaac closed." },
    sync: { state: "idle", reloadAction: "none", message: "Idle." },
    checkedAt: "2026-12-20T22:00:00.000Z",
  };

  const passReport = {
    valid: true,
    itemId: "ember_charm",
    luaValidator: { engine: "wasmoon", luaVersion: "Lua 5.4 (wasmoon)", runtimeVersion: "Lua 5.4" },
    checks: [
      { id: "required-files", status: "pass", message: "All 4 required files present" },
      { id: "lua-syntax", status: "pass", message: "Lua syntax valid (Lua 5.4 (wasmoon))" },
    ],
    errors: [],
    warnings: [],
    truncatedSummary: "No validation errors.",
  };

  const failReport = {
    valid: false,
    itemId: "bad_item",
    luaValidator: { engine: "wasmoon", luaVersion: "Lua 5.4 (wasmoon)", runtimeVersion: "Lua 5.4" },
    checks: [
      { id: "lua-safety", status: "fail", message: "1 forbidden Lua pattern detected" },
    ],
    errors: [
      { check: "lua-safety", code: "forbidden-os-execute", message: "Forbidden Lua pattern", line: 2 },
    ],
    warnings: [],
    truncatedSummary: "Validation failed (1 error):\n- [lua-safety/forbidden-os-execute] (line 2) Forbidden Lua pattern",
  };

  let currentReport = passReport;
  const doc = createMockWorkbenchDocument();
  const controller = mountWorkbench({
    doc,
    api: {
      getStatus: async () => stubStatus,
      listDrafts: async () => [],
      validatePackage: async () => currentReport,
      inspectPackage: async () => ({
        packageDir: "C:/Projects/tboi-agent/content-contract/samples/ember-charm",
        packageLabel: "content-contract/samples/ember-charm",
        itemId: "ember_charm",
        spec: {
          itemId: "ember_charm",
          name: "Ember Charm",
          description: "Warmth beneath the ribs",
          quality: 2,
          itemType: "passive",
          gameplaySummary: "Grants +0.5 damage.",
          callbacksNeeded: ["MC_EVALUATE_CACHE"],
          testScenario: {
            setup: "Start Save File 2.",
            action: "Give Ember Charm.",
            expected: "+0.5 damage.",
          },
        },
        xml: '<passive id="ember_charm" name="Ember Charm" quality="2" gfx="custom/ember_charm.png" />',
        lua: 'return { id = "ember_charm" }',
        iconDataUrl: "data:image/png;base64,iVBORw0KGgo=",
        tearDataUrl: null,
        validation: currentReport,
      }),
    },
    pollIntervalMs: 0,
  });
  t.after(() => controller.destroy());

  await controller.validatePackage();
  assert.equal(doc.byId.get("validation-overall-badge").dataset.validationState, "pass");
  assert.equal(doc.byId.get("validation-overall-badge").textContent, "Pass");
  assert.equal(doc.byId.get("validation-errors-box").hidden, true);
  assert.equal(doc.byId.get("validation-checks-list").children.length, 2);
  assert.match(doc.byId.get("lua-code-box").textContent, /ember_charm/);
  assert.match(doc.byId.get("xml-summary-box").textContent, /Ember Charm/);
  assert.equal(doc.byId.get("preview-icon-stage").children[0].tagName, "IMG");

  currentReport = failReport;
  await controller.validatePackage();
  assert.equal(doc.byId.get("validation-overall-badge").dataset.validationState, "fail");
  assert.match(doc.byId.get("validation-overall-badge").textContent, /Failed \(1 error\)/);
  assert.equal(doc.byId.get("validation-errors-box").hidden, false);
  assert.match(doc.byId.get("validation-errors-box").textContent, /forbidden-os-execute/);

  assert.equal(formatValidationSummary(null).state, "idle");
  assert.equal(formatValidationSummary(passReport).state, "pass");
  assert.equal(formatValidationSummary(failReport).state, "fail");
});

test("collectWorkbenchStatus reflects real package sync impact when packageDir and targetModDir are provided", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tboi-status-sync-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const samplePkgDir = path.join(rootDir, "content-contract", "samples", "ember-charm");
  const modDir = path.join(dir, "live_sprite_swap_demo");

  const statusBefore = await collectWorkbenchStatus({
    packageDir: samplePkgDir,
    targetModDir: modDir,
    probeBridge: async ({ port }) => ({ state: "stopped", port, message: "Bridge stopped." }),
    probeIsaac: async () => ({
      state: "closed",
      isaacRunning: false,
      launcherRunning: false,
      pids: [],
      message: "Isaac is closed.",
    }),
  });

  assert.equal(statusBefore.sync.state, "restart-required");
  assert.equal(statusBefore.sync.reloadAction, "restart");
  assert.equal(statusBefore.sync.canSyncNow, true);
  assert.equal(statusBefore.sync.modFolderName, "live_sprite_swap_demo");
  assert.equal(statusBefore.sync.reloadCommand, "luamod live_sprite_swap_demo");
});

test("mountWorkbench handles Sync, Reload, Launch, and Open log actions and refreshes status", async (t) => {
  let getStatusCalls = 0;
  let currentSyncState = { state: "lua-only", reloadAction: "luamod", reloadCommand: "luamod live_sprite_swap_demo", message: "Lua changed." };

  const doc = createMockWorkbenchDocument();
  const controller = mountWorkbench({
    doc,
    api: {
      getStatus: async () => {
        getStatusCalls++;
        return {
          app: { state: "ready", version: "0.1.0-beta.1", nodeVersion: "24.0.0", electronVersion: "45.8.2" },
          bridge: { state: "stopped", port: 3000, message: "Bridge stopped." },
          isaac: { state: "running", isaacRunning: true, launcherRunning: false, pids: [8844], message: "Isaac running." },
          sync: currentSyncState,
          checkedAt: "2026-12-20T22:00:00.000Z",
        };
      },
      listDrafts: async () => [],
      syncPackage: async () => {
        currentSyncState = { state: "synced", reloadAction: "none", reloadCommand: "luamod live_sprite_swap_demo", message: "Synced." };
        return {
          ok: true,
          status: "synced-lua-only",
          copied: ["custom_items/ember_charm/item.lua"],
          reloadCommand: "luamod live_sprite_swap_demo",
          guidance: {
            steps: ["Run: luamod live_sprite_swap_demo"],
            saveSafetyNote: "Save File 2 or 3 only.",
          },
          message: 'Synced 1 Lua file(s). Run "luamod live_sprite_swap_demo".',
        };
      },
      getReloadGuidance: async () => ({
        ok: true,
        guidance: {
          title: "Full restart required",
          summary: "Close Isaac before syncing XML changes.",
          action: "restart",
          impact: "restart-required",
          reloadCommand: "luamod live_sprite_swap_demo",
          steps: ["Close Isaac.", "Click Sync.", "Click Launch."],
          saveSafetyNote: "Always test on Save File 2 or 3 only.",
        },
        plan: {
          impact: "restart-required",
          changedFiles: [{ targetRelative: "custom_items/ember_charm/item.xml", kind: "xml", reason: "modified" }],
        },
      }),
      launchRepentogon: async () => ({
        ok: false,
        status: "already-running",
        message: "Isaac is already running.",
      }),
      openLog: async () => ({
        ok: false,
        status: "missing-log",
        logPath: "C:\\missing\\log.txt",
        message: "Isaac log file not found.",
      }),
    },
    pollIntervalMs: 0,
  });
  t.after(() => controller.destroy());

  const callsBeforeSync = getStatusCalls;
  await controller.syncPackage();
  assert.ok(getStatusCalls > callsBeforeSync, "syncPackage should refresh status bar immediately");
  assert.equal(doc.byId.get("session-feedback-panel").dataset.sessionTone, "ok");
  assert.equal(doc.byId.get("reload-command-text").textContent, "luamod live_sprite_swap_demo");
  assert.equal(doc.byId.get("reload-command-box").hidden, false);
  assert.equal(doc.byId.get("session-files-list").children.length, 1);
  assert.match(doc.byId.get("session-save-safety").textContent, /Save File 2 or 3/i);

  await controller.loadReloadGuidance();
  assert.equal(doc.byId.get("session-feedback-panel").dataset.sessionTone, "warn");
  assert.equal(doc.byId.get("session-feedback-badge").textContent, "Restart required");
  assert.equal(doc.byId.get("session-steps-list").children.length, 3);

  const callsBeforeLaunch = getStatusCalls;
  await controller.launchRepentogon();
  assert.ok(getStatusCalls > callsBeforeLaunch, "launchRepentogon should refresh status bar immediately");
  assert.equal(doc.byId.get("session-feedback-panel").dataset.sessionTone, "warn");
  assert.equal(doc.byId.get("session-feedback-badge").textContent, "Already running");

  await controller.openIsaacLog();
  assert.equal(doc.byId.get("session-feedback-panel").dataset.sessionTone, "warn");
  assert.equal(doc.byId.get("session-feedback-badge").textContent, "Log missing");
});

test("preload, HTML, and mountWorkbench wire Milestone 6 art generation controls and previews", async (t) => {
  const [html, preload] = await Promise.all([
    readFile(path.join(rootDir, "workbench", "index.html"), "utf8"),
    readFile(path.join(rootDir, "desktop", "preload.cjs"), "utf8"),
  ]);

  assert.ok(
    preload.includes('ipcRenderer.invoke("workbench:generate-art"'),
    "preload must expose workbench:generate-art IPC channel",
  );
  for (const id of [
    "draft-custom-tears",
    "art-backend-select",
    "generate-art-btn",
    "art-preview-panel",
    "art-status-badge",
    "art-status-message",
    "art-tear-summary",
  ]) {
    assert.match(html, new RegExp(`id="${id}"`));
  }

  let artResponse = {
    ok: true,
    backendRequested: "placeholder",
    backendUsed: "placeholder",
    icon: {
      width: 32,
      height: 32,
      sha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      dataUrl: "data:image/png;base64,iVBORw0KGgo=",
    },
    tear: {
      width: 256,
      height: 64,
      pixelsSha256: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      atlasSha256: "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
      anm2Sha256: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
      dataUrl: "data:image/png;base64,iVBORw0KGgo=",
      defaultAnimation: "RegularTear6",
      variantCount: 13,
      variants: [],
    },
  };

  let lastPayload = null;
  const doc = createMockWorkbenchDocument();
  const controller = mountWorkbench({
    doc,
    api: {
      getStatus: async () => ({
        app: { state: "ready", version: "0.1.0-beta.1", nodeVersion: "24.0.0", electronVersion: "45.8.2" },
        bridge: { state: "stopped", port: 3000, message: "Bridge stopped." },
        isaac: { state: "closed", isaacRunning: false, launcherRunning: false, pids: [], message: "Isaac closed." },
        sync: { state: "idle", reloadAction: "none", message: "Idle." },
        checkedAt: "2026-12-20T22:00:00.000Z",
      }),
      listDrafts: async () => [],
      generateArt: async (payload) => {
        lastPayload = payload;
        return artResponse;
      },
    },
    pollIntervalMs: 0,
  });
  t.after(() => controller.destroy());

  doc.byId.get("draft-custom-tears").checked = true;
  doc.byId.get("draft-custom-tears").dispatchEvent("change");
  doc.byId.get("art-backend-select").value = "placeholder";
  doc.byId.get("art-backend-select").dispatchEvent("change");

  await controller.generateArt();
  assert.equal(lastPayload.hasCustomTears, true);
  assert.equal(lastPayload.backend, "placeholder");
  assert.equal(doc.byId.get("art-status-badge").dataset.artState, "ready");
  assert.equal(doc.byId.get("preview-icon-stage").children[0].tagName, "IMG");
  assert.equal(doc.byId.get("preview-tear-stage").children[0].tagName, "IMG");
  assert.equal(doc.byId.get("art-tear-summary").hidden, false);
  assert.match(doc.byId.get("art-tear-summary").textContent, /RegularTear1/);
  assert.match(doc.byId.get("art-tear-summary").textContent, /RegularTear13/);

  artResponse = {
    ok: false,
    code: "COMFYUI_UNAVAILABLE",
    backendRequested: "comfyui",
    error: "ComfyUI is not running at http://127.0.0.1:8188.",
  };
  doc.byId.get("art-backend-select").value = "comfyui";
  doc.byId.get("art-backend-select").dispatchEvent("change");
  await controller.generateArt();
  assert.equal(doc.byId.get("art-status-badge").dataset.artState, "error");
  assert.match(doc.byId.get("art-status-message").textContent, /ComfyUI is not running/i);
});

test("mountWorkbench wires Milestone 7 authoring, human review invalidation, review-gated sync, and revision restoration", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tboi-workbench-m7-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const store = createWorkbenchStore({ baseDir: dir });
  const stubStatus = {
    app: { state: "ready", version: "0.1.0-beta.1", nodeVersion: "24.0.0", electronVersion: "45.8.2" },
    bridge: { state: "stopped", port: 3000, message: "Bridge stopped." },
    isaac: { state: "closed", isaacRunning: false, launcherRunning: false, pids: [], message: "Isaac closed." },
    sync: { state: "idle", reloadAction: "none", message: "Idle." },
    checkedAt: "2026-12-20T22:00:00.000Z",
  };

  const packageViews = new Map();
  let lastAuthorPayload = null;
  let lastEditPayload = null;
  let lastSyncPayload = null;

  const doc = createMockWorkbenchDocument();
  const controller = mountWorkbench({
    doc,
    api: {
      getStatus: async () => stubStatus,
      listDrafts: () => store.listDrafts(),
      getDraft: (draftId) => store.getDraft(draftId),
      createDraft: (input) => store.createDraft(input),
      saveRevision: (draftId, input) => store.saveRevision(draftId, input),
      inspectPackage: async (pkgDir) => packageViews.get(pkgDir) || null,
      authorItem: async (payload) => {
        lastAuthorPayload = payload;
        const pkgDir = path.join(dir, "packages", "draft-m7", "rev-0001");
        const spec = {
          schemaVersion: 1,
          itemId: "solar_chime",
          name: "Solar Chime",
          description: "Rings with golden light",
          quality: payload.quality,
          itemType: payload.itemType,
          tags: ["passive"],
          hasCustomTears: Boolean(payload.hasCustomTears),
          callbacksNeeded: ["MC_EVALUATE_CACHE"],
          requiredApis: ["ModCallbacks.MC_EVALUATE_CACHE"],
          gameplaySummary: payload.prompt,
          testScenario: { setup: "Save 2", action: "Give", expected: "Boost" },
        };
        const xml = '<passive id="solar_chime" name="Solar Chime" description="Rings with golden light" quality="3" gfx="custom/solar_chime.png" />\n';
        const lua = 'return { id = "solar_chime", v = 1 }\n';
        const validationReport = {
          valid: true,
          itemId: "solar_chime",
          checks: [{ id: "lua-syntax", status: "pass", message: "ok" }],
          errors: [],
          warnings: [],
          truncatedSummary: "No validation errors.",
        };
        const reviewState = { approved: false, approvedAt: null, luaSha256: "hash-v1" };
        const created = await store.createDraft({
          draftId: "draft-m7",
          title: payload.title,
          prompt: payload.prompt,
          refinement: payload.refinement,
          quality: payload.quality,
          itemType: payload.itemType,
          notes: payload.notes,
          packagePath: pkgDir,
          spec,
          validationReport,
          reviewState,
        });
        const packageView = {
          packageDir: pkgDir,
          packageLabel: "packages/draft-m7/rev-0001",
          itemId: "solar_chime",
          spec,
          xml,
          lua,
          iconDataUrl: "data:image/png;base64,iVBORw0KGgo=",
          tearDataUrl: null,
          validation: validationReport,
          isSample: false,
          reviewState,
        };
        packageViews.set(pkgDir, packageView);
        return { ok: true, draft: created.draft, revision: created.revision, packageView };
      },
      saveAuthoredEdits: async (payload) => {
        lastEditPayload = payload;
        const pkgDir = path.join(dir, "packages", payload.draftId, "rev-0002");
        const validationReport = {
          valid: true,
          itemId: payload.spec.itemId,
          checks: [{ id: "lua-syntax", status: "pass", message: "ok" }],
          errors: [],
          warnings: [],
          truncatedSummary: "No validation errors.",
        };
        const reviewState = payload.reviewedByHuman
          ? { approved: true, approvedAt: "2026-12-20T22:05:00.000Z", luaSha256: "hash-v2" }
          : { approved: false, approvedAt: null, luaSha256: "hash-v2" };
        const saved = await store.saveRevision(payload.draftId, {
          title: payload.title,
          prompt: payload.prompt,
          refinement: payload.refinement,
          quality: payload.quality,
          itemType: payload.itemType,
          notes: payload.notes,
          parentRevisionId: payload.parentRevisionId,
          packagePath: pkgDir,
          spec: payload.spec,
          validationReport,
          reviewState,
        });
        const packageView = {
          packageDir: pkgDir,
          packageLabel: "packages/draft-m7/rev-0002",
          itemId: payload.spec.itemId,
          spec: payload.spec,
          xml: payload.xml,
          lua: payload.lua,
          iconDataUrl: "data:image/png;base64,iVBORw0KGgo=",
          tearDataUrl: null,
          validation: validationReport,
          isSample: false,
          reviewState,
        };
        packageViews.set(pkgDir, packageView);
        return { ok: true, draft: saved.draft, revision: saved.revision, packageView };
      },
      syncPackage: async (arg) => {
        lastSyncPayload = arg;
        if (!arg?.reviewState?.approved) {
          return {
            ok: false,
            status: "review-required",
            copied: [],
            message: "Review and approve the item Lua before syncing to Isaac.",
          };
        }
        return {
          ok: true,
          status: "synced",
          copied: ["custom_items/solar_chime/item.lua"],
          reloadCommand: "luamod live_sprite_swap_demo",
          message: "Synced.",
        };
      },
    },
    pollIntervalMs: 0,
  });
  t.after(() => controller.destroy());

  await controller.loadDrafts();

  // 1. Author rev-0001 via Generate (template + placeholder)
  doc.byId.get("draft-title").value = "Solar Chime";
  doc.byId.get("draft-title").dispatchEvent("input");
  doc.byId.get("draft-prompt").value = "Grants +0.85 damage.";
  doc.byId.get("draft-prompt").dispatchEvent("input");

  await controller.authorCurrentItem();
  assert.equal(lastAuthorPayload.providerMode, "template");
  assert.equal(lastAuthorPayload.artBackend, "placeholder");
  assert.equal(doc.byId.get("review-status-badge").dataset.reviewState, "unreviewed");
  assert.match(doc.byId.get("spec-editor").value, /"solar_chime"/);
  assert.match(doc.byId.get("lua-code-box").value, /v = 1/);

  // 2. Syncing unreviewed revision passes review metadata and renders review-required guidance
  await controller.syncPackage();
  assert.equal(lastSyncPayload.draftId, "draft-m7");
  assert.equal(lastSyncPayload.revisionId, "rev-0001");
  assert.equal(lastSyncPayload.reviewState.approved, false);
  assert.equal(doc.byId.get("session-feedback-panel").dataset.sessionTone, "warn");
  assert.equal(doc.byId.get("session-feedback-badge").textContent, "Review required");

  // 3. Checking human review then editing Lua automatically unchecks human review
  doc.byId.get("human-review-checkbox").checked = true;
  doc.byId.get("human-review-checkbox").dispatchEvent("change");
  assert.equal(controller.state.humanReviewChecked, true);

  doc.byId.get("lua-code-box").value = 'return { id = "solar_chime", v = 2 }\n';
  doc.byId.get("lua-code-box").dispatchEvent("input");
  assert.equal(doc.byId.get("human-review-checkbox").checked, false);
  assert.equal(controller.state.humanReviewChecked, false);
  assert.equal(doc.byId.get("review-status-badge").dataset.reviewState, "unreviewed");

  // 4. Re-approve and save edited revision rev-0002
  doc.byId.get("human-review-checkbox").checked = true;
  doc.byId.get("human-review-checkbox").dispatchEvent("change");
  await controller.saveAuthoredEdits();
  assert.equal(lastEditPayload.reviewedByHuman, true);
  assert.equal(doc.byId.get("review-status-badge").dataset.reviewState, "approved");
  assert.match(doc.byId.get("lua-code-box").value, /v = 2/);

  // 5. Syncing approved revision succeeds
  await controller.syncPackage();
  assert.equal(lastSyncPayload.revisionId, "rev-0002");
  assert.equal(lastSyncPayload.reviewState.approved, true);
  assert.equal(doc.byId.get("session-feedback-panel").dataset.sessionTone, "ok");

  // 6. Selecting historical rev-0001 restores unedited Lua & unreviewed badge
  await controller.selectRevision("rev-0001");
  assert.equal(doc.byId.get("review-status-badge").dataset.reviewState, "unreviewed");
  assert.match(doc.byId.get("lua-code-box").value, /v = 1/);
  assert.equal(doc.byId.get("human-review-checkbox").checked, false);

  assert.equal(formatReviewSummary({ approved: true }).state, "approved");
  assert.equal(formatReviewSummary({ approved: true }, { luaDirty: true }).state, "unreviewed");
});

test("mountWorkbench wires Milestone 9 log scenario scanning, revision-bound truncated errors, and Save File 2/3 recording", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tboi-workbench-m9-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const draftsDir = path.join(dir, "drafts");
  const wbStore = createWorkbenchStore({ baseDir: draftsDir });
  const scenarioStore = createScenarioStore({ draftsDir });

  const fixtureLogPath = path.join(dir, "isaac-log.txt");
  const { writeFile } = await import("node:fs/promises");
  await writeFile(
    fixtureLogPath,
    [
      "[INFO] - Binding of Isaac: Repentance+ v1.9.7.12.J273",
      '[INFO] - [Lua] [NebiusBridge] state {"repentogon_version":"v1.1.3"}',
      '[INFO] - [Lua] [WORKBENCH_SCENARIO] {"itemId":"wall_breaker","revisionId":"rev-0001","event":"loaded"}',
      '[INFO] - [Lua] [WORKBENCH_SCENARIO] {"itemId":"wall_breaker","revisionId":"rev-0001","event":"assert_pass","detail":"Wall opened","saveSlot":3}',
      '[INFO] - [Lua] [WORKBENCH_SCENARIO] {"itemId":"wall_breaker","revisionId":"rev-0002","event":"loaded"}',
      '[INFO] - [Lua] Error in "MC_USE_ITEM" call: ...custom_items/wall_breaker/item.lua:42: attempt to index a nil value (local \'room\')',
      "stack traceback:",
      "\t...custom_items/wall_breaker/item.lua:42: in function 'onUse'",
    ].join("\n"),
    "utf8",
  );

  const created = await wbStore.createDraft({
    draftId: "draft-m9",
    title: "Wall Breaker",
    prompt: "Breaks an inner room wall.",
    refinement: "6 charges.",
    quality: 4,
    itemType: "active",
    notes: "rev 1",
    spec: {
      itemId: "wall_breaker",
      testScenario: {
        setup: "Save File 2 or 3.",
        action: "Use facing inner wall.",
        expected: "Wall tile breaks.",
      },
    },
  });
  await wbStore.saveRevision(created.draft.draftId, {
    title: "Wall Breaker",
    prompt: "Breaks an inner room wall.",
    refinement: "6 charges; v2 edit.",
    quality: 4,
    itemType: "active",
    notes: "rev 2",
    spec: {
      itemId: "wall_breaker",
      testScenario: {
        setup: "Save File 2 or 3.",
        action: "Use facing inner wall.",
        expected: "Wall tile breaks.",
      },
    },
  });

  const rev2FilePath = path.join(draftsDir, "draft-m9", "revisions", "rev-0002.json");
  const rev2Before = await readFile(rev2FilePath, "utf8");

  const stubStatus = {
    app: { state: "ready", version: "0.1.0-beta.1", nodeVersion: "24.0.0", electronVersion: "45.8.2" },
    bridge: { state: "stopped", port: 3000, message: "Bridge stopped." },
    isaac: { state: "closed", isaacRunning: false, launcherRunning: false, pids: [], message: "Isaac closed." },
    sync: { state: "idle", reloadAction: "none", message: "Idle." },
    checkedAt: "2026-12-20T22:00:00.000Z",
  };

  const doc = createMockWorkbenchDocument();
  const controller = mountWorkbench({
    doc,
    api: {
      getStatus: async () => stubStatus,
      listDrafts: () => wbStore.listDrafts(),
      getDraft: (draftId) => wbStore.getDraft(draftId),
      inspectLogScenario: (input) =>
        inspectIsaacLogScenario({
          ...input,
          logPath: fixtureLogPath,
          scenarioStore,
        }),
      recordScenarioResult: async (input) => {
        try {
          const saved = await scenarioStore.recordScenarioResult(input);
          return {
            ok: true,
            report: saved.report,
            latestSavedResult: saved.latest,
            savedResults: saved.savedResults,
          };
        } catch (error) {
          return { ok: false, code: error.code, error: error.message };
        }
      },
    },
    pollIntervalMs: 0,
  });
  t.after(() => controller.destroy());

  await controller.loadDrafts();
  await controller.selectDraft("draft-m9");

  // Active revision is rev-0002; scan log -> fail with truncated Lua error bound to rev-0002.
  assert.match(doc.byId.get("log-revision-badge").textContent, /rev-0002/);
  await controller.scanIsaacLog();
  assert.equal(doc.byId.get("log-parsed-status").dataset.scenarioStatus, "fail");
  assert.equal(doc.byId.get("log-truncated-error").hidden, false);
  assert.match(doc.byId.get("log-truncated-error").textContent, /rev-0002/);
  assert.match(doc.byId.get("log-truncated-error").textContent, /attempt to index a nil value/);
  assert.match(doc.byId.get("log-game-version").textContent, /Repentance\+/);
  assert.equal(doc.byId.get("log-repentogon-version").textContent, "v1.1.3");

  // Save File 1 must be rejected cleanly with inline error.
  const rejectedSlot1 = await controller.recordLiveScenario({
    saveSlot: 1,
    status: "pass",
    observedResult: "Should fail safety guard",
  });
  assert.equal(rejectedSlot1, null);
  assert.equal(doc.byId.get("log-form-error").hidden, false);
  assert.match(doc.byId.get("log-form-error").textContent, /Save File 1/i);

  // Record fail on Save File 2 for rev-0002.
  const recordedFail = await controller.recordLiveScenario({
    saveSlot: 2,
    status: "fail",
    observedResult: "Nil room crash reproduced on Save File 2.",
  });
  assert.equal(recordedFail.ok, true);
  assert.equal(doc.byId.get("log-saved-count").textContent, "1");
  assert.equal(doc.byId.get("log-saved-results-list").children.length, 1);

  // Switch to historical rev-0001 -> rev-0002 error/results cleared, rev-0001 scans as pass!
  await controller.selectRevision("rev-0001");
  assert.match(doc.byId.get("log-revision-badge").textContent, /rev-0001/);
  assert.equal(doc.byId.get("log-truncated-error").hidden, true);
  await controller.scanIsaacLog();
  assert.equal(doc.byId.get("log-parsed-status").dataset.scenarioStatus, "pass");
  assert.equal(doc.byId.get("log-truncated-error").hidden, true);

  const recordedPass = await controller.recordLiveScenario({
    saveSlot: 3,
    status: "pass",
    observedResult: "Confirmed wall break on Save File 3.",
  });
  assert.equal(recordedPass.ok, true);
  assert.equal(doc.byId.get("log-saved-count").textContent, "1");

  // Switch back to rev-0002 and confirm its saved fail report restores automatically.
  await controller.selectRevision("rev-0002");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(doc.byId.get("log-saved-count").textContent, "1");
  assert.equal(doc.byId.get("log-saved-results-list").children[0].dataset.scenarioStatus, "fail");
  assert.equal(doc.byId.get("log-saved-results-list").children[0].dataset.saveSlot, "2");

  // Immutable rev-0002.json MUST remain untouched!
  const rev2After = await readFile(rev2FilePath, "utf8");
  assert.equal(rev2After, rev2Before);

  assert.equal(formatLogScenarioSummary(null).status, "idle");
  assert.equal(formatLogScenarioSummary(null, { scanning: true }).status, "scanning");
  assert.equal(formatLogScenarioSummary({ parsedStatus: "fail", parsedReason: "Lua err" }).status, "fail");
});
