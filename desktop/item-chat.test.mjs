import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";
import { readItemPackage, writeItemPackage } from "../bridge/item-package.mjs";
import { createItemLibrary } from "../bridge/item-library.mjs";
import { createAuthorProvider } from "../bridge/item-author.mjs";
import { buildChatPackage } from "../bridge/item-build.mjs";
import { assertItemEffect } from "../bridge/item-effect.mjs";
import { inferItemIntent } from "../bridge/item-intent.mjs";
import { installChatItem, uninstallChatItem } from "../bridge/item-install.mjs";
import { createItemChat } from "./item-chat.mjs";

function fixture(overrides = {}) {
  const entries = new Map();
  const calls = [];
  const chat = createItemChat({
    library: {
      async migrate() { calls.push("migrate"); },
      list: () => [...entries.values()],
      get: (id) => entries.get(id),
      put(record) {
        calls.push("save");
        entries.set(record.itemId, record);
        return record;
      },
      remove(id) { entries.delete(id); },
    },
    getSession: () => ({ state: "closed", targetModDir: "test" }),
    getBackend: () => "placeholder",
    infer({ message, previous }) {
      calls.push("infer");
      return { name: message, effect: previous?.effect ?? "stat_up", gameplaySummary: "+1 damage" };
    },
    build() { calls.push("build"); },
    checkEffect() { calls.push("check"); },
    install() {
      calls.push("install");
      return { installed: true, message: "Restart Isaac." };
    },
    uninstall() { calls.push("uninstall"); return { removed: true }; },
    ...overrides,
  });
  return { chat, entries, calls };
}

test("IPC rejects invalid token budgets before starting generation", async () => {
  const { chat, calls } = fixture();
  for (const maxOutputTokens of [0, 511, 32769, 1234.5, null, "8192"]) {
    await assert.rejects(chat.send({ message: "Test", maxOutputTokens }), /token limit/);
  }
  assert.deepEqual(calls, []);
});

test("one send checks before install, rename keeps identity and conversation", async () => {
  const { chat, calls } = fixture();
  const first = await chat.send({ message: "Big Hit" });
  assert.deepEqual(calls, ["migrate", "infer", "build", "check", "install", "save"]);
  await assert.rejects(access(first.packageDir), { code: "ENOENT" });
  const edited = await chat.send({ itemId: first.itemId, message: "Bigger Hit" });
  assert.equal(edited.itemId, first.itemId);
  assert.equal(edited.messages.length, 4);
  assert.match(edited.messages.at(-1).content, /Restart Isaac/);
  assert.deepEqual(await chat.list(), [edited]);
  const other = await chat.send({ message: "Big Hit" });
  assert.notEqual(other.itemId, first.itemId);
  await chat.remove(first.itemId);
  assert.equal(calls.at(-1), "uninstall");
  assert.deepEqual(await chat.list(), [other]);
});

test("Send installs into an isolated mod, survives library restart and removes the item", async (t) => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "chat-library-"));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const targetModDir = path.join(rootDir, "mod");
  await mkdir(path.join(targetModDir, "content"), { recursive: true });
  await writeFile(path.join(targetModDir, "main.lua"), 'local mod = RegisterMod("test", 1)\n');
  const xml = path.join(targetModDir, "content/items.xml");
  await writeFile(xml, "<items>\n</items>\n");
  const closed = () => ({ state: "closed", isaacRunning: false, targetModDir });
  const { chat } = fixture({
    rootDir,
    library: createItemLibrary({ rootDir }),
    getSession: closed,
    infer: inferItemIntent,
    modelClient: ({ kind, input }) => kind === "intent"
      ? { name: "Big Hit", description: "Damage up", gameplaySummary: "Extra damage",
          effect: "stat_up", quality: 2, charges: 0, itemType: "passive", artNeeds: ["icon"], hasCustomTears: false }
      : createAuthorProvider().draft({ input }),
    install: (args) => installChatItem(args, closed),
    uninstall: (args) => uninstallChatItem(args, closed),
    build: buildChatPackage,
    checkEffect: assertItemEffect,
  });
  const png = await sharp({ create: { width: 32, height: 32, channels: 3, background: "blue" } }).png().toBuffer();
  const item = await chat.send({ message: "Damage up", references: ["data:image/png;base64," + png.toString("base64")] });
  assert.match(item.messages[0].references[0], /^data:image\/webp;base64,/);
  assert.match(item.intent.artDirection, /Reference colors/);
  assert.ok(item.installed, item.messages.at(-1).content);
  assert.match(await readFile(xml, "utf8"), /Big Hit/);
  await access(path.join(item.packageDir, "item.lua"));
  assert.deepEqual(await createItemLibrary({ rootDir }).list(), [item]);
  const retried = await chat.sync(item.itemId);
  assert.equal(retried.record.installed, true);
  assert.equal((await readFile(xml, "utf8")).match(/Big Hit/g).length, 1);
  await chat.remove(item.itemId);
  assert.doesNotMatch(await readFile(xml, "utf8"), /Big Hit/);
});

const custom = {
  name: "Ember Charm", description: "Warmth beneath the ribs", itemType: "passive",
  quality: 2, charges: 0, artNeeds: ["icon"], hasCustomTears: false,
  effect: "custom", fidelity: "exact", wish: "Burn enemies on contact",
  delivered: "Touching an enemy sets it on fire.", gap: "",
  gameplaySummary: "Original summary",
  composition: {
    triggers: ["contact"], callbacks: ["MC_PRE_PLAYER_COLLISION"],
    apis: ["Entity:AddBurn"], actions: ["burn"], assets: [],
  },
};

test("exact custom edits recover imported context and describe only delivered behavior", async () => {
  const progress = [];
  const modelClient = () => assert.fail("unexpected model call");
  const { chat, entries, calls } = fixture({
    modelClient,
    infer(request) {
      if (!request.previous) {
        assert.equal(request.message, "Old Charm");
        assert.equal(request.modelClient, undefined);
        return { effect: "stat_up" };
      }
      assert.equal(request.modelClient, modelClient);
      assert.deepEqual(request.previous, { effect: "stat_up", name: "Old Charm", gameplaySummary: "More damage" });
      return custom;
    },
  });
  entries.set("old_charm", { name: "Old Charm", intent: "More damage", messages: [] });
  const item = await chat.send({ itemId: "old_charm", message: custom.wish }, step => progress.push(step));
  assert.equal(item.itemId, "old_charm");
  assert.equal(item.messages.at(-1).content, custom.delivered + "\n\nRestart Isaac.");
  assert.ok(!progress.some(step => step.includes("approximation")));
  assert.deepEqual(calls, ["migrate", "build", "check", "install", "save"]);
});

test("lookalike persists composition and one gap across restart and a blocked update", async (t) => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "chat-lookalike-"));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const sample = await readItemPackage(path.resolve(import.meta.dirname, "../content-contract/samples/ember-charm"));
  const gap = "The fire lasts two seconds.";
  const intent = { ...custom, fidelity: "lookalike", wish: "Burn enemies forever", gap, gameplaySummary: gap };
  const progress = [];
  const { chat } = fixture({
    rootDir, library: createItemLibrary({ rootDir }),
    infer: () => intent,
    async build({ packageDir, intent: received }) {
      assert.deepEqual(received, intent);
      assert.ok(progress.some(step => step.includes("approximation")));
      await writeItemPackage(packageDir, {
        spec: sample.spec, xml: sample.xml, lua: sample.lua, iconBuffer: await readFile(sample.iconPath),
      });
    },
  });
  const references = Array(2).fill("data:image/png;base64," + (await readFile(sample.iconPath)).toString("base64"));
  const item = await chat.send({ message: intent.wish, references }, step => progress.push(step));
  assert.equal(item.messages[0].references.length, 2);
  assert.equal(item.messages.at(-1).content, custom.delivered + "\n\nWhat differs: " + gap + "\n\nRestart Isaac.");
  const reopened = fixture({
    library: createItemLibrary({ rootDir }),
    infer({ previous, message }) {
      assert.deepEqual(previous, intent);
      return { effect: "custom", fidelity: "blocked", wish: message, reason: "Cannot persist fire across runs." };
    },
  });
  await assert.rejects(reopened.chat.send({ itemId: item.itemId, message: "Keep fire between runs" }),
    /Cannot persist fire across runs.*draft is still here/);
  assert.deepEqual(reopened.calls, []);
  assert.deepEqual(await reopened.chat.open(item.itemId), item);
});

test("a blocked wish explains the actual limit even when the art service is unavailable", async () => {
  const { chat, calls } = fixture({
    getBackend: () => "comfyui",
    ensureArt: () => assert.fail("A blocked wish needs no art"),
    infer: () => ({ effect: "custom", fidelity: "blocked", reason: "Save edits are unavailable." }),
  });
  await assert.rejects(chat.send({ message: "Edit my save" }), /Save edits are unavailable/);
  assert.deepEqual(calls, ["migrate"]);
});

test("legacy unsupported and incomplete custom responses stop before authoring", async () => {
  for (const reply of [{ effect: "unsupported" }, { ...custom, fidelity: "lookalike" }]) {
    const { chat, calls } = fixture({ infer: () => reply });
    await assert.rejects(chat.send({ message: "Throw potions" }), /draft is still here/);
    assert.deepEqual(calls, ["migrate"]);
  }
});

test("malformed model output stays distinct from provider errors", async () => {
  const broken = fixture({ infer: inferItemIntent, modelClient: () => "broken" });
  await assert.rejects(broken.chat.send({ message: "Damage up" }), /draft is still here/);
  const offline = fixture({ infer: inferItemIntent, modelClient() { throw new Error("Offline"); } });
  await assert.rejects(offline.chat.send({ message: "Damage up" }), /Offline/);
});

test("failed install or removal preserves the library entry", async () => {
  const { chat, entries } = fixture({
    install: () => ({ installed: false, message: "Install blocked" }),
    uninstall: () => ({ removed: false, message: "Removal blocked" }),
  });
  const item = { itemId: "bow", messages: [], installed: true };
  entries.set("bow", item);
  await assert.rejects(chat.send({ itemId: "bow", message: "Edit" }), /Install blocked/);
  await assert.rejects(chat.remove("bow"), /Removal blocked/);
  assert.equal(await chat.open("bow"), item);
});

test("effect failure leaves the working item intact and cleans the staged package", async () => {
  let staged;
  const { chat, entries, calls } = fixture({
    checkEffect({ packageDir }) {
      staged = packageDir;
      throw new Error("Missing arc");
    },
  });
  const current = { itemId: "bow", messages: [], installed: true };
  entries.set("bow", current);
  await assert.rejects(chat.send({ itemId: "bow", message: "Arc" }), /Missing arc/);
  assert.equal(await chat.open("bow"), current);
  assert.deepEqual(calls, ["migrate", "infer", "build"]);
  await assert.rejects(access(staged), { code: "ENOENT" });
});

test("reject unsafe requests and overlapping mutations before generation", async () => {
  for (const state of ["error", "running"]) {
    const { chat, calls } = fixture({ getSession: () => ({ state }) });
    await assert.rejects(chat.send({ message: "Hit" }), /Isaac/);
    assert.deepEqual(calls, []);
  }
  const { chat } = fixture();
  await assert.rejects(chat.send({ message: "Hit", references: ["file:///bad.png"] }), /picture/);
  await assert.rejects(chat.send({ message: " " }), /idea/);
  await assert.rejects(chat.send({ message: "Hit", itemId: "../" }), /Invalid/);
  const first = chat.send({ message: "Hit" });
  await assert.rejects(chat.send({ message: "Again" }), /Wait/);
  await first;
  await assert.rejects(fixture({ smoke: true }).chat.send({ message: "Hit" }), /disabled/);
});
