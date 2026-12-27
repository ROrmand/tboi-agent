import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { mkdtempSync } from "node:fs";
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
  const rootDir = mkdtempSync(path.join(os.tmpdir(), "chat-fixture-"));
  test.after(() => rm(rootDir, { recursive: true, force: true }));
  const entries = new Map();
  const calls = [];
  const chat = createItemChat({
    rootDir,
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
      return { name: message, quality: 2, itemType: "passive", effect: previous?.effect ?? "stat_up", gameplaySummary: "+1 damage" };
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

test("one send saves locally, rename keeps identity and conversation", async () => {
  const { chat, calls } = fixture();
  const first = await chat.send({ message: "Big Hit" });
  assert.deepEqual(calls, ["migrate", "infer", "build", "check", "save"]);
  await assert.rejects(access(first.packageDir), { code: "ENOENT" });
  const edited = await chat.send({ itemId: first.itemId, message: "Bigger Hit" });
  assert.equal(edited.itemId, first.itemId);
  assert.equal(edited.messages.length, 4);
  assert.match(edited.messages.at(-1).content, /Saved locally/);
  assert.deepEqual(await chat.open(edited.itemId), edited);
  const other = await chat.send({ message: "Big Hit" });
  assert.notEqual(other.itemId, first.itemId);
  await chat.remove(first.itemId);
  assert.ok(!calls.includes("uninstall"));
  assert.deepEqual((await chat.list()).map(item => item.itemId), [other.itemId]);
});

test("only explicit installation writes to an isolated mod and removal cleans an earlier installed revision", async (t) => {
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
  assert.equal(item.installed, false, item.messages.at(-1).content);
  assert.match(item.messages.at(-1).content, /Big Hit · Quality 2 · passive[\s\S]*Extra damage/);
  assert.doesNotMatch(await readFile(xml, "utf8"), /Big Hit/);
  await access(path.join(item.packageDir, "item.lua"));
  const restarted = fixture({ library: createItemLibrary({ rootDir }), getSession: () => ({ state: "running" }) });
  assert.deepEqual(await restarted.chat.resume(item.conversationId), item);
  const send = message => restarted.chat.send({ conversationId: item.conversationId, message });
  const art = await send("Show artwork");
  assert.deepEqual(art.messages.at(-1).previews, [{ id: "icon", dataUrl: item.iconDataUrl }]);
  assert.equal((await send("Show animations")).messages.at(-1).previews, undefined);
  assert.match((await send("Explain design")).messages.at(-1).content, /Extra damage/);
  assert.equal((await send("Install package")).failed, true);
  assert.deepEqual(restarted.calls, []);
  assert.doesNotMatch(await readFile(xml, "utf8"), /Big Hit/);
  const installed = await chat.send({ conversationId: item.conversationId, message: "Install package" });
  assert.equal(installed.installed, true, installed.messages.at(-1).content);
  assert.match(await readFile(xml, "utf8"), /Big Hit/);
  assert.deepEqual(await restarted.chat.open(item.itemId), installed);
  const retried = await chat.sync(item.itemId);
  assert.equal(retried.record.installed, true);
  assert.equal((await readFile(xml, "utf8")).match(/Big Hit/g).length, 1);
  const edit = await chat.send({ itemId: item.itemId, message: "Add more damage" });
  assert.equal(edit.installed, false, edit.messages.at(-1).content);
  await chat.remove(item.itemId);
  await assert.rejects(chat.resume(item.conversationId), /not found/);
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

test("exact custom edits recover imported context and describe delivered behavior", async () => {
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
  assert.ok(item.messages.at(-1).content.includes(custom.delivered));
  assert.ok(!progress.some(step => step.includes("approximation")));
  assert.deepEqual(calls, ["migrate", "build", "check", "save"]);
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
  assert.ok(item.messages.at(-1).content.includes(custom.delivered + "\n\nWhat differs: " + gap));
  const reopened = fixture({
    library: createItemLibrary({ rootDir }),
    infer({ previous, message }) {
      assert.deepEqual(previous, intent);
      return { effect: "custom", fidelity: "blocked", wish: message, reason: "Cannot persist fire across runs." };
    },
  });
  const failed = await expectFailure(reopened.chat.send({ itemId: item.itemId, message: "Keep fire between runs" }),
    /Cannot persist fire across runs.*draft is still here/);
  assert.equal(failed.packageDir, item.packageDir);
  assert.deepEqual(reopened.calls, []);
  assert.deepEqual(await reopened.chat.open(item.itemId), failed);
});

async function expectFailure(request, reason) {
  const result = await request;
  assert.equal(result.failed, true);
  assert.match(result.messages.at(-1).content, reason);
  return result;
}

test("a blocked wish explains the actual limit even when the art service is unavailable", async () => {
  const { chat, calls } = fixture({
    getBackend: () => "comfyui",
    ensureArt: () => assert.fail("A blocked wish needs no art"),
    infer: () => ({ effect: "custom", fidelity: "blocked", reason: "Save edits are unavailable." }),
  });
  await expectFailure(chat.send({ message: "Edit my save" }), /Save edits are unavailable/);
  assert.deepEqual(calls, ["migrate"]);
});

test("legacy unsupported and incomplete custom responses stop before authoring", async () => {
  const unsupported = fixture({ infer: () => ({ effect: "unsupported" }) });
  await expectFailure(unsupported.chat.send({ message: "Throw potions" }), /draft is still here/);
  assert.deepEqual(unsupported.calls, ["migrate"]);
  const lookalike = fixture({ infer: () => ({ ...custom, fidelity: "lookalike" }) });
  await expectFailure(lookalike.chat.send({ message: "Throw potions" }), /lookalike reply omitted what differs.*draft is still here/);
  assert.deepEqual(lookalike.calls, ["migrate"]);
});

test("malformed model output stays distinct from provider errors", async () => {
  const broken = fixture({ infer: inferItemIntent, modelClient: () => "broken" });
  await expectFailure(broken.chat.send({ message: "Damage up" }), /Invalid item intent JSON.*draft is still here/);
  const incomplete = fixture({
    infer: inferItemIntent,
    modelClient: () => ({ name: "Spark", description: "Sparks", gameplaySummary: "Sparks on walls" }),
  });
  await expectFailure(incomplete.chat.send({ message: "Damage up" }), /Invalid item intent field: itemType.*draft is still here/);
  const offline = fixture({ infer: inferItemIntent, modelClient() { throw new Error("Offline"); } });
  await expectFailure(offline.chat.send({ message: "Damage up" }), /Offline/);
});

test("failed imported install or removal preserves the library entry", async () => {
  const { chat, entries } = fixture({
    install: () => ({ installed: false, message: "Install blocked" }),
    uninstall: () => ({ removed: false, message: "Removal blocked" }),
  });
  const item = { itemId: "bow", messages: [], installed: true };
  entries.set("bow", item);
  await expectFailure(chat.send({ itemId: "bow", message: "Install package" }), /imported/);
  await assert.rejects(chat.remove("bow"), /Removal blocked/);
  assert.equal(entries.get("bow"), item);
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
  await expectFailure(chat.send({ itemId: "bow", message: "Arc" }), /Missing arc/);
  assert.equal(entries.get("bow"), current);
  assert.deepEqual(calls, ["migrate", "infer", "build"]);
  await assert.rejects(access(staged), { code: "ENOENT" });
});

test("reject unsafe requests and overlapping mutations before generation", async () => {
  for (const state of ["error", "running"]) {
    const { chat, calls } = fixture({ getSession: () => ({ state }) });
    await expectFailure(chat.send({ message: "Hit" }), /Isaac/);
    assert.deepEqual(calls, ["migrate"]);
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

test("failed first turn is durable before inference and resumable without a library item", async (t) => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "chat-retry-"));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const library = createItemLibrary({ rootDir });
  let pending;
  const { chat } = fixture({ rootDir, library, async infer() {
    const dir = path.join(rootDir, "conversations");
    const [file] = await readdir(dir);
    pending = JSON.parse(await readFile(path.join(dir, file), "utf8"));
    throw new Error("Offline Bearer fake-secret\nprivate details");
  } });
  const failed = await expectFailure(chat.send({ message: "Make a star" }), /Offline.*draft/);
  assert.deepEqual(pending.messages, [{ role: "user", content: "Make a star" }]);
  assert.equal("itemId" in failed, false);
  assert.doesNotMatch(JSON.stringify(failed), /fake-secret|private details/);
  assert.deepEqual(await chat.list(), []);
  const { conversationId } = failed;
  let prompt;
  let context;
  const retry = fixture({ rootDir, modelClient(request) {
    prompt = JSON.parse(request.prompt);
    return "Let's give it a halo.";
  }, infer({ turns }) {
    context = turns;
    return custom;
  } });
  assert.deepEqual(await retry.chat.resume(conversationId), failed);
  await assert.rejects(retry.chat.resume("../bad"), /Invalid/);
  const answer = await retry.chat.send({ conversationId, message: "Explain design" });
  assert.equal(answer.turnKind, "chat");
  assert.deepEqual(prompt.turns, failed.messages);
  assert.equal(prompt.lastError, failed.lastError);
  const built = await retry.chat.send({ conversationId, message: "Try again" });
  assert.deepEqual(context, answer.messages);
  assert.equal(built.failed, false);
  assert.equal(built.conversationId, conversationId);
  assert.ok(built.itemId);
  await assert.rejects(retry.chat.send({ itemId: "other", conversationId, message: "Retry" }), /mismatch/);
});

test("a failed build keeps the design and reference thumbnails for a retry after restart", async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "chat-design-"));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const sample = await readItemPackage(path.resolve(import.meta.dirname, "../content-contract/samples/ember-charm"));
  const references = ["data:image/png;base64," + (await readFile(sample.iconPath)).toString("base64")];
  const first = fixture({ rootDir, infer: () => custom, build({ onRejected }) { onRejected({ lua: "broken", errors: "syntax" }); throw new Error("Artwork unavailable"); } });
  const stopped = await expectFailure(first.chat.send({ message: custom.wish, references }), /Artwork unavailable/);
  assert.deepEqual(await first.chat.list(), []);
  const { conversationId } = stopped;
  const second = fixture({ rootDir, infer: () => assert.fail("must reuse saved design"), build({ rejected, intent }) {
    assert.deepEqual(intent, custom);
    assert.deepEqual(rejected, { lua: "broken", errors: "syntax" });
    second.calls.push("build");
  } });
  const built = await second.chat.send({ conversationId, message: "Could you finalize this item draft?" });
  assert.equal(built.rejected, undefined);
  assert.equal(built.lastError, undefined);
  assert.equal(built.messages[0].references.length, 1);
  assert.equal(built.failed, false, built.messages.at(-1).content);
  assert.equal(built.draftIntent, undefined);
  assert.equal(built.installed, false);
  assert.match(built.messages.at(-1).content, /Would you like to install/);
  const explanation = await second.chat.send({ conversationId, message: "Explain design" });
  assert.match(explanation.messages.at(-1).content, /Entity:AddBurn/);
  assert.equal(second.calls.filter(call => call === "build").length, 1);
});

test("a token limit becomes a reply without retrying or publishing a package", async () => {
  let calls = 0;
  const { chat } = fixture({ infer: inferItemIntent, modelClient() {
    calls++;
    return { choices: [{ finish_reason: "length" }] };
  } });
  const result = await expectFailure(chat.send({ message: "Create an item" }), /token limit/);
  assert.equal(calls, 1);
  assert.equal(result.messages.at(-1).role, "assistant");
  assert.deepEqual(await chat.list(), []);
});

test("local animation previews use saved sheets and long discussions disclose omitted context", async () => {
  const sample = await readItemPackage(path.resolve(import.meta.dirname, "../content-contract/samples/ember-charm"));
  const dataUrl = "data:image/png;base64," + (await readFile(sample.iconPath)).toString("base64");
  const effectPreviews = [{ id: "fire", dataUrl }];
  const tearDataUrl = "data:image/webp;base64," + (await sharp(sample.iconPath).webp().toBuffer()).toString("base64");
  let prompt;
  const { chat, entries, calls } = fixture({
    getSession() { throw new Error("Local turns need no session"); },
    modelClient(request) { prompt = JSON.parse(request.prompt); return "A short answer."; },
  });
  entries.set("ember_charm", { itemId: "ember_charm", name: custom.name, intent: custom,
    messages: Array(9).fill({ role: "user", content: "old" }), tearDataUrl, effectPreviews });
  const animation = await chat.send({ itemId: "ember_charm", message: "Show animations" });
  assert.deepEqual(animation.messages.at(-1).previews, [{ id: "tear", dataUrl: tearDataUrl }, ...effectPreviews]);
  const answer = await chat.send({ conversationId: animation.conversationId, message: "Should we change it?" });
  assert.match(answer.messages.at(-1).content, /older messages/);
  assert.equal(prompt.item.name, custom.name);
  assert.ok(prompt.turns.length < animation.messages.length);
  assert.doesNotMatch(JSON.stringify(prompt), /base64/);
  assert.deepEqual(calls, ["migrate"]);
});
