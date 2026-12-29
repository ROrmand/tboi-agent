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
import {
  formatStatusSnapshot,
  mountWorkbench,
  stripIpcErrorPrefix,
} from "../workbench/app.mjs";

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

test("renderer HTML, preload script, and status view-model expose the chat and advanced tools", async () => {
  const [html, preload] = await Promise.all([
    readFile(path.join(rootDir, "workbench", "index.html"), "utf8"),
    readFile(path.join(rootDir, "desktop", "preload.cjs"), "utf8"),
  ]);

  for (const id of ["workbench-root", "library", "new-item", "thread", "composer", "send", "chatbot", "sequence", "assets", "advanced", "ed-build", "ed-save", "status-bar"]) {
    assert.ok(html.includes(`id="${id}"`));
  }
  assert.doesNotMatch(html, /<dialog|open-editor|ed-auto|spec-editor|save-slot/i);
  assert.match(preload, /contextBridge\.exposeInMainWorld\("workbenchApi"/);
  assert.match(preload, /ipcRenderer\.invoke\("workbench:resume-conversation"/);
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

function mockElement() {
  const handlers = new Map();
  const attributes = new Map();
  return {
    children: [], value: "", dataset: {}, scrollHeight: 100, clientHeight: 100, scrollTop: 0,
    addEventListener(type, handler) { handlers.set(type, handler); },
    fire(type, options) { return handlers.get(type)({ preventDefault() {}, ...options }); },
    click() { return this.fire("click"); },
    setAttribute(key, value) { attributes.set(key, String(value)); },
    getAttribute(key) { return attributes.get(key); },
    appendChild(child) { this.children.push(child); },
    replaceChildren(...nodes) { this.children = nodes; },
    add(child) { this.children.push(child); },
    append(...children) { this.children.push(...children); },
    focus() {},
  };
}

const item = {
  itemId: "bottle", name: "Bottle", description: "Glowing tears", quality: 0,
  itemType: "passive", updatedAt: "2026-12-19T12:00:00Z", installed: true,
  packageDir: "/bottle", iconDataUrl: "data:image/png;base64,AAAA",
  messages: [{ role: "user", content: "Make a bottle" }, { role: "assistant", content: "Done" }],
};

async function fixture(overrides = {}, confirmAction = () => true, localStorage) {
  const html = await readFile(path.join(rootDir, "workbench", "index.html"), "utf8");
  const elements = Object.fromEntries([...html.matchAll(/id="([^"]+)"/g)].map(([, id]) => [id, mockElement()]));
  let progress;
  const api = {
    listItems: async () => [item],
    openItem: async id => { assert.equal(id, item.itemId); return item; },
    onProgress(listener) { progress = listener; return () => { progress = null; }; },
    ...overrides,
  };
  const doc = { defaultView: { localStorage, Option: class {} }, getElementById: id => elements[id], createElement: mockElement };
  for (const node of Object.values(elements)) node.ownerDocument = doc;
  const mounted = mountWorkbench({
    doc,
    compact: { matches: false, addEventListener() {} }, api, confirmAction,
  });
  await mounted.ready;
  return { ...elements, ...mounted, progressEvent: line => progress?.(line) };
}

test("composer saves the token limit between launches and sends the chosen value", async () => {
  const data = new Map();
  const storage = { getItem: key => data.get(key), setItem: (key, value) => data.set(key, value) };
  const first = await fixture({}, undefined, storage);
  const limit = first["token-limit"];
  assert.equal(limit.value, "8192");
  limit.value = "12400";
  limit.fire("change");
  limit.value = "99999";
  limit.fire("change");
  let sent;
  const next = await fixture({ sendMessage(input) { sent = input; return item; } }, undefined, storage);
  assert.equal(next["token-limit"].value, "12400");
  next.message.value = "Test";
  await next.composer.fire("submit");
  assert.equal(sent.maxOutputTokens, 12400);
});

test("chat sends once, shows progress, and replaces the same library row on follow-up", async () => {
  const calls = [];
  const pending = Promise.withResolvers();
  const ui = await fixture({
    listItems: async () => [],
    sendMessage: input => {
      calls.push(input);
      return calls.length === 1 ? pending.promise : { ...item, name: "Brighter bottle" };
    },
  });
  ui.message.value = " Make a bottle ";
  const task = ui.composer.fire("submit");
  assert.equal(ui.send.disabled, true);
  assert.equal(ui.messages.children[0].textContent, "Make a bottle");
  const activity = ui.messages.children[1];
  const [summary, steps] = activity.children;
  assert.equal(activity.open, true);
  assert.equal(activity.dataset.state, "running");
  ui.thread.scrollHeight = 500;
  ui.thread.scrollTop = 370;
  ui.progressEvent("Drawing");
  assert.equal(ui.thread.scrollTop, 500);
  ui.progressEvent({});
  ui.progressEvent(" ");
  ui.progressEvent("Checking");
  assert.deepEqual(steps.children.map(row => [row.textContent, row.dataset.state]),
    [["Drawing", "done"], ["Checking", "running"]]);
  ui.message.value = "duplicate";
  await ui.composer.fire("submit");
  pending.resolve(item);
  await task;
  assert.equal(activity.open, false);
  assert.equal(activity.dataset.state, "done");
  assert.equal(summary.textContent, "Completed · 2 steps");
  assert.equal(steps.children[1].dataset.state, "done");
  ui.progressEvent("late");
  assert.equal(steps.children.length, 2);
  assert.equal(ui.card.hidden, false);
  assert.equal(ui.messages.children[1], activity);
  assert.equal(ui.messages.children[2].textContent, "Done");
  assert.equal(ui.items.children[0].getAttribute("aria-current"), "true");
  assert.match(ui.items.children[0].children[1].children[2].textContent, /Quality 0/);
  ui.message.value = "brighter";
  await ui.composer.fire("submit");
  assert.deepEqual(calls, [
    { itemId: null, message: "Make a bottle", maxOutputTokens: 8192 },
    { itemId: "bottle", message: "brighter", maxOutputTokens: 8192 },
  ]);
  assert.equal(ui.items.children.length, 1);
  assert.match(ui.items.children[0].title, /Brighter bottle/);
  ui.destroy();
  ui.progressEvent("late");
  assert.equal(steps.children.length, 2);
});

test("a failed first turn stays visible across restart and the follow-up continues it", async () => {
  const data = new Map();
  const storage = {
    getItem: key => data.get(key), setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key),
  };
  const draft = {
    conversationId: "ab378829-ed45-4ad4-a2c2-297007af2d26", turnKind: "generate", failed: true,
    messages: [{ role: "user", content: "Make a bottle" }, { role: "assistant", content: "The design hit the token limit." }],
  };
  const first = await fixture({ listItems: async () => [], sendMessage: async () => draft }, undefined, storage);
  first.message.value = draft.messages[0].content;
  await first.composer.fire("submit");
  assert.equal(first.message.value, "");
  assert.equal(first.messages.children[0].textContent, draft.messages[0].content);
  assert.equal(first.messages.children[1].dataset.state, "failed");
  assert.equal(first.messages.children[2].textContent, draft.messages[1].content);
  assert.equal(first.card.hidden, true);
  assert.equal(first.count.textContent, "0");
  first.destroy();
  let sent;
  const second = await fixture({
    listItems: async () => [],
    resumeConversation: async id => { assert.equal(id, draft.conversationId); return draft; },
    sendMessage: async input => { sent = input; return { ...item, conversationId: draft.conversationId }; },
  }, undefined, storage);
  assert.ok(second.messages.children.some(row => row.textContent === draft.messages[1].content));
  assert.equal(second["retry-draft"].hidden, false);
  await second["retry-draft"].click();
  assert.equal(sent.message, "Retry");
  assert.equal(sent.conversationId, draft.conversationId);
  assert.equal(second.count.textContent, "1");
  await second["new-item"].click();
  assert.equal(second.messages.children.length, 0);
  assert.equal(data.has("workbench.conversationId"), false);
  second.destroy();
});

test("opening a legacy package restores PNG previews and tab shortcuts keep the composer intact", async () => {
  const preview = { id: "tear_burst", dataUrl: "data:image/png;base64,AAAA" };
  const calls = [];
  const item = { itemId: "b", conversationId: "c", name: "Bottle", packageDir: "/b",
    messages: [{ role: "assistant", content: "Frames", previews: [preview, { id: "bad", dataUrl: "file:///x" }] }] };
  const ui = await fixture({
    listItems: async () => [item], openItem: async () => item,
    syncItem: async id => {
      calls.push(id);
      return { record: { ...item, installed: true }, message: "Installed." };
    },
  });
  await ui.items.children[0].click();
  assert.equal(calls.length, 0);
  assert.equal(ui["package-actions"].hidden, false);
  const strips = ui.messages.children[0].children;
  assert.equal(strips.length, 1);
  assert.equal(strips[0].children[1].alt, "tear burst");
  ui.message.value = "Keep draft";
  await ui.review.click();
  assert.equal(ui["sequence-panel"].hidden, false);
  assert.equal(ui["ed-start"].hidden, true);
  assert.match(ui["ed-hint"].textContent, /revise/);
  await ui.chatbot.click();
  assert.equal(ui["sequence-panel"].hidden, true);
  assert.equal(ui.chatbot.getAttribute("aria-pressed"), "true");
  assert.equal(calls.length, 0);
  await ui.install.click();
  assert.deepEqual(calls, ["b"]);
  assert.equal(ui.message.value, "Keep draft");
  assert.equal(ui["ed-note"].textContent, "Installed.");
});

test("chat opens the saved plan, saves edits before a revision, and blocks stale installs", async () => {
  const actions = [];
  const plan = JSON.parse(await readFile(path.join(rootDir, "content-contract/plans/casino-wheel.json"), "utf8"));
  const record = { ...item, name: plan.item.name, editorProject: true, buildCurrent: true, turnKind: "generate" };
  const ui = await fixture({
    getStatus: async () => null,
    listItems: async () => [record],
    openItem: async () => record,
    editor: async input => {
      actions.push(input.action);
      if (input.action === "open") return { itemId: record.itemId, plan, files: {}, hashes: {} };
      if (input.action === "save") {
        assert.equal(input.project.plan.item.name, "My wheel");
        record.buildCurrent = false;
      }
    },
    sendMessage: async input => {
      actions.push("send");
      assert.equal(input.itemId, record.itemId);
      assert.equal(input.message, "Make it spin twice");
      plan.item.name = "Double spin";
      return { ...record, name: plan.item.name };
    },
  });
  await ui.items.children[0].click();
  assert.equal(ui.install.disabled, false);
  await ui.advanced.click();
  const name = ui["ed-fields"].children[0].children[0];
  name.value = "My wheel";
  name.onchange();
  assert.equal(ui["ed-name"].textContent, "My wheel");
  assert.equal(ui.sync.disabled, true);
  assert.equal(ui.install.disabled, true);
  ui["ed-undo"].onclick();
  assert.equal(ui.install.disabled, false);
  ui["ed-redo"].onclick();
  await ui.chatbot.click();
  ui.message.value = "Make it spin twice";
  await ui.composer.fire("submit");
  assert.deepEqual(actions, ["open", "save", "send", "open"]);
  assert.equal(ui["ed-name"].textContent, "Double spin");
  assert.equal(ui["ed-build"].disabled, false);
  assert.equal(ui["card-install"].disabled, true);
  assert.equal(ui.count.textContent, "1");
});

test("reopening a saved visual edit lists its pending redraws in the header", async () => {
  const plan = JSON.parse(await readFile(path.join(rootDir, "content-contract/plans/casino-wheel.json"), "utf8"));
  const record = { ...item, editorProject: true, buildCurrent: false };
  const ui = await fixture({
    listItems: async () => [record], openItem: async () => record,
    editor: async () => ({ itemId: record.itemId, plan, files: {}, hashes: { wheel: "0".repeat(64) } }),
  });
  await ui.items.children[0].click();
  assert.equal(ui["ed-pending"].hidden, false);
  assert.match(ui["ed-pending"].textContent, /Awaiting redraw .*wheel/);
  assert.equal(ui.install.disabled, true);
});

test("Generate art builds only the requested successful chat draft", async () => {
  const plan = JSON.parse(await readFile(path.join(rootDir, "content-contract/plans/casino-wheel.json"), "utf8"));
  const project = { itemId: item.itemId, plan, files: {}, hashes: {} };
  const record = { ...item, editorProject: true, turnKind: "generate" };
  const actions = [];
  const ui = await fixture({
    sendMessage: async () => record,
    openItem: async () => record,
    editor: async input => {
      actions.push(input.action);
      if (input.action === "open") return project;
      assert.equal(input.project.itemId, item.itemId);
      return { project, built: true, statuses: {} };
    },
  });
  ui["generate-art"].checked = true;
  ui.message.value = "Make a wheel";
  await ui.composer.fire("submit");
  assert.deepEqual(actions, ["open", "generate"]);
  assert.equal(ui["generate-art"].checked, false);
  assert.equal(ui["assets-panel"].hidden, false);
  await ui.chatbot.click();
  record.turnKind = "chat";
  ui["generate-art"].checked = true;
  ui.message.value = "How does it work?";
  await ui.composer.fire("submit");
  assert.deepEqual(actions, ["open", "generate"]);
});

test("activity respects scroll position, marks failure, replaces on retry, and clears on switch", async () => {
  let attempt = 0;
  const pending = Promise.withResolvers();
  const other = { ...item, itemId: "charm", name: "Charm" };
  const ui = await fixture({
    listItems: async () => [other],
    openItem: async id => (id === other.itemId ? other : item),
    sendMessage: () => (attempt++ === 0 ? pending.promise : Promise.resolve(item)),
  });
  ui.message.value = "Make a bottle";
  const task = ui.composer.fire("submit");
  ui.thread.scrollHeight = 900;
  ui.thread.scrollTop = 42;
  ui.progressEvent("Drawing frame 2 of 4");
  assert.equal(ui.thread.scrollTop, 42);
  pending.reject(new Error("Offline"));
  await task;
  const [panel] = ui.messages.children;
  assert.equal(panel.open, true);
  assert.equal(panel.dataset.state, "failed");
  assert.equal(panel.children[0].textContent, "Failed · 1 step");
  assert.equal(panel.children[1].children[0].dataset.state, "failed");
  assert.equal(ui.thread.scrollTop, 42);
  await ui.composer.fire("submit");
  assert.equal(ui.messages.children.length, 3);
  assert.equal(ui.messages.children.includes(panel), false);
  const retryPanel = ui.messages.children[1];
  assert.equal(retryPanel.dataset.state, "done");
  await ui.items.children[1].click();
  assert.equal(ui.messages.children.length, 2);
  assert.equal(ui.messages.children.includes(retryPanel), false);
  assert.equal(ui.messages.children[0].textContent, "Make a bottle");
  assert.equal(ui.messages.children[1].textContent, "Done");
});

test("background art status clears independently and frame strips stay on the item card", async () => {
  let notify;
  const record = { ...item, effectPreviews: [
    { id: "placed_object", dataUrl: "data:image/png;base64,AAAA" },
    { id: "effect", dataUrl: "https://example.com/image.png" },
    { id: " ", dataUrl: "data:image/png;base64,AAAA" },
    null,
  ] };
  const ui = await fixture({
    onArtStatus(callback) { notify = callback; return () => { notify = null; }; },
    listItems: async () => [record], openItem: async () => record,
  });
  notify("Starting art server…");
  assert.equal(ui["art-status"].textContent, "Starting art server…");
  assert.equal(ui.message.disabled, false);
  await ui.items.children[0].click();
  assert.equal(ui.items.children[0].children[1].children.length, 3);
  const copy = ui.card.children[0].children[1];
  assert.equal(copy.children.length, 4);
  const strip = copy.children[3];
  assert.equal(strip.children[0].textContent, "placed object");
  assert.equal(strip.children[1].src, record.effectPreviews[0].dataUrl);
  strip.children[1].fire("error");
  assert.equal(strip.hidden, true);
  notify("  ");
  assert.equal(ui["art-status"].textContent, "");
  ui.destroy();
  assert.equal(notify, null);
});

test("item cards show animated tears and replay one-shot effects", async () => {
  const dataUrl = "data:image/webp;base64,UklGRgAAAABXRUJQ";
  const record = { ...item, tearDataUrl: dataUrl, effectPreviews: [{ id: "effect", dataUrl }] };
  const ui = await fixture({ listItems: async () => [record], openItem: async () => record });
  await ui.items.children[0].click();
  const [, , , tear, effect] = ui.card.children[0].children[1].children;
  assert.equal(tear.children[1].src, dataUrl);
  assert.equal(effect.children[2].textContent, "Replay");
  effect.children[1].src = "";
  await effect.children[2].click();
  assert.equal(effect.children[1].src, dataUrl);
  ui.destroy();
});

test("storyboard plays saved clips in order, clears on replay, completion, navigation and teardown", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const clips = [
    ["tear", "RegularTear6", 533], ["projectile", "Idle", 533],
    ["placed_object", "Idle", 800], ["placed_object", "Arm", 800], ["effect", "Play", 400],
  ];
  const storyboard = clips.map(([asset, clip]) => ({
    asset, clip, event: "hit", description: "Spark", motion: "pulse", end: "timeout",
  }));
  const url = i => "data:image/webp;base64,AAA" + i;
  const record = { ...item, installed: false, intent: { storyboard }, tearDataUrl: url(0),
    effectPreviews: ["projectile", "placed_object_idle", "placed_object_arm", "effect"]
      .map((id, i) => ({ id, dataUrl: url(i + 1) })).reverse() };
  const ui = await fixture({ listItems: async () => [record], openItem: async () => record });
  await ui.items.children[0].click();
  const [, list, note, screen, actions] = ui.card.children[1].children;
  const [play, edit] = actions.children;
  assert.equal(play.disabled, false);
  assert.match(note.textContent, /30 fps/);
  assert.equal(list.children.length, 5);
  edit.click();
  assert.match(ui.message.value, /storyboard/);
  ui.message.value = "Make the spark blue";
  edit.click();
  assert.equal(ui.message.value, "Make the spark blue");
  play.click();
  const first = screen.children[0].src;
  t.mock.timers.tick(300);
  play.click();
  assert.notEqual(screen.children[0].src, first);
  for (const [i, [, , duration]] of clips.entries()) {
    t.mock.timers.tick(duration - 1);
    assert.equal(screen.children.length, 1);
    assert.ok(screen.children[0].src.endsWith(url(i).split(",")[1]));
    assert.equal(list.children[i].getAttribute("aria-current"), "step");
    t.mock.timers.tick(1);
  }
  assert.deepEqual(screen.children, []);
  play.click();
  await ui.items.children[0].click();
  t.mock.timers.tick(533);
  assert.deepEqual(screen.children, []);
  const [, , , nextScreen, nextActions] = ui.card.children[1].children;
  nextActions.children[0].click();
  ui.destroy();
  t.mock.timers.tick(533);
  assert.deepEqual(nextScreen.children, []);
});

test("storyboard keeps stages readable when a saved animation is unavailable", async () => {
  const record = { ...item, intent: { storyboard: [{ asset: "effect", clip: "Play", description: "Flash" }] },
    effectPreviews: [{ id: "effect", dataUrl: "https://example.org/flash.webp" }] };
  const ui = await fixture({ listItems: async () => [record], openItem: async () => record });
  await ui.items.children[0].click();
  const [, list, , , actions] = ui.card.children[1].children;
  assert.equal(list.children[0].children[1].textContent, "Flash");
  assert.equal(actions.children[0].disabled, true);
  ui.destroy();
});

function mockPictureApis(t) {
  const decoder = globalThis.ImageDecoder;
  globalThis.ImageDecoder = class {
    constructor({ data }) {
      this.tracks = { selectedTrack: { frameCount: new Uint8Array(data)[0] } };
    }
    close() {}
  };
  t.after(() => {
    if (decoder) globalThis.ImageDecoder = decoder;
    else delete globalThis.ImageDecoder;
  });
  if (!Uint8Array.prototype.toBase64) {
    Uint8Array.prototype.toBase64 = function () { return Buffer.from(this).toString("base64"); };
    t.after(() => { delete Uint8Array.prototype.toBase64; });
  }
}

test("pictures stay with their draft through removal, switching items and retrying Send", async t => {
  mockPictureApis(t);
  const calls = [];
  const ui = await fixture({
    sendMessage: async input => {
      calls.push(input);
      if (calls.length === 1) throw new Error("Offline");
      return { ...item, messages: [{ role: "user", content: input.message, references: input.references }] };
    },
  });
  const file = type => new File([Uint8Array.of(1)], "picture", { type });
  ui.pictures.files = [file("image/png"), file("image/jpeg")];
  await ui.pictures.fire("change");
  await ui.composer.fire("drop", { dataTransfer: { files: [file("image/webp")] } });
  await ui.composer.fire("paste", { clipboardData: { files: [file("image/png")] } });
  assert.equal(ui.attach.disabled, true);
  assert.equal(ui["picture-note"].hidden, false);
  await ui.composer.fire("submit");
  assert.equal(calls.length, 0);
  await ui.composer.fire("drop", { dataTransfer: { files: [file("image/png")] } });
  assert.match(ui.error.textContent, /4 pictures/);
  ui.references.children[1].children[1].click();
  assert.equal(ui.attach.disabled, false);
  ui.message.value = "Match these";
  await ui.items.children[0].click();
  assert.equal(ui.references.children.length, 0);
  await ui["new-item"].click();
  await ui.composer.fire("submit");
  assert.equal(ui.message.value, "Match these");
  const references = ["png", "webp", "png"].map(type => `data:image/${type};base64,AQ==`);
  assert.deepEqual(ui.references.children.map(frame => frame.children[0].src), references);
  await ui.composer.fire("submit");
  assert.deepEqual(calls[1], { itemId: null, message: "Match these", maxOutputTokens: 8192, references });
  assert.equal(ui.references.children.length, 0);
  assert.deepEqual(ui.messages.children[0].children[0].children.map(frame => frame.children[0].src), references);
  await ui["new-item"].click();
  assert.equal(ui.references.children.length, 0);
});

test("invalid picture batches leave drafts intact and plain text paste uses the browser default", async t => {
  mockPictureApis(t);
  const ui = await fixture();
  ui.composer.fire("paste", { clipboardData: { files: [] }, preventDefault: () => assert.fail() });
  const valid = new File([Uint8Array.of(1)], "a.png", { type: "image/png" });
  for (const [invalid, error] of [
    [{ type: "image/gif" }, /static/],
    [{ type: "image/png", size: 5 * 1024 * 1024 + 1 }, /5 MiB/],
    [new File([Uint8Array.of(2)], "b.webp", { type: "image/webp" }), /static/],
  ]) {
    ui.pictures.files = [valid, invalid];
    await ui.pictures.fire("change");
    assert.match(ui.error.textContent, error);
    assert.equal(ui.references.children.length, 0);
  }
});

test("failed sends preserve conversation and unsent text separately for each item", async () => {
  const ui = await fixture({
    sendMessage: async () => { throw new Error("Error invoking remote method 'send': Error: Offline"); },
  });
  ui.message.value = "new idea";
  await ui.items.children[0].click();
  assert.equal(ui.message.value, "");
  ui.message.value = "more light";
  await ui.composer.fire("submit");
  assert.equal(ui.error.textContent, "Offline");
  assert.equal(ui.messages.children.length, 3);
  assert.equal(ui.messages.children[2].dataset.state, "failed");
  assert.equal(ui.message.value, "more light");
  assert.equal(ui.send.disabled, false);
  await ui["new-item"].click();
  assert.equal(ui.message.value, "new idea");
  assert.equal(ui.card.hidden, true);
  await ui.items.children[0].click();
  assert.equal(ui.message.value, "more light");
  assert.equal(stripIpcErrorPrefix("Error: retry"), "retry");
});

test("advanced tools inspect only the selected package and confirm deletion", async () => {
  let confirmed = false;
  const calls = [];
  const ui = await fixture({
    getStatus: async () => null,
    inspectPackage: async dir => { calls.push(dir); return { lua: "<script>", spec: {} }; },
    validatePackage: async dir => { calls.push(dir); return { message: "Valid" }; },
    deleteItem: async id => calls.push(id),
  }, () => confirmed);
  await ui.advanced.click();
  assert.equal(ui.inspect.disabled, true);
  await ui.chatbot.click();
  await ui.items.children[0].click();
  await ui.advanced.click();
  await ui.inspect.click();
  assert.equal(ui.details.children[1].children[1].textContent, "<script>");
  await ui.validate.click();
  assert.equal(ui.result.textContent, "Valid");
  await ui.delete.click();
  assert.deepEqual(calls, ["/bottle", "/bottle"]);
  confirmed = true;
  await ui.delete.click();
  assert.equal(calls.at(-1), "bottle");
  assert.equal(ui.card.hidden, true);
  assert.equal(ui.count.textContent, "0");
  assert.equal(ui["advanced-panel"].hidden, true);
});

test("library load failures can be retried", async () => {
  let attempts = 0;
  const ui = await fixture({ listItems: async () => {
    if (!attempts++) throw new Error("Cannot read library");
    return [item];
  } });
  assert.equal(ui.retry.hidden, false);
  await ui.retry.click();
  assert.equal(ui.retry.hidden, true);
  assert.equal(ui.count.textContent, "1");
});
