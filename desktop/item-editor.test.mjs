import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";
import { createItemProjects } from "../bridge/item-project.mjs";
import { createItemLibrary } from "../bridge/item-library.mjs";
import { installChatItem, uninstallChatItem } from "../bridge/item-install.mjs";
import { computePackageManifest, readItemPackage, writeItemPackage } from "../bridge/item-package.mjs";
import { generatePartArt } from "../bridge/part-art.mjs";
import { createHttpModelComplete } from "../bridge/item-author.mjs";
import { createItemChat } from "./item-chat.mjs";
import { createItemEditor } from "./item-editor.mjs";
import { editArt } from "../workbench/editor/art.mjs";
import { reviseProject } from "../bridge/plan-revision.mjs";

async function fixture(t, overrides = {}) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "editor-flow-"));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const targetModDir = path.join(rootDir, "mod");
  await mkdir(path.join(targetModDir, "content"), { recursive: true });
  await writeFile(path.join(targetModDir, "main.lua"), 'local mod = RegisterMod("test", 1)\n');
  await writeFile(path.join(targetModDir, "content/items.xml"), "<items>\n</items>\n");
  const closed = () => ({ state: "closed", isaacRunning: false, targetModDir });
  const projects = createItemProjects({ rootDir });
  const library = createItemLibrary({ rootDir });
  const services = { rootDir, library, projects, getSession: closed, getBackend: () => "placeholder",
    install: input => installChatItem(input, closed), uninstall: input => uninstallChatItem(input, closed),
    ...overrides };
  const chat = createItemChat(services);
  const request = createItemEditor({ ...services, chat });
  const project = await request({ action: "sample" });
  const restart = () => createItemChat({ ...services, library: createItemLibrary({ rootDir }),
    projects: createItemProjects({ rootDir }) });
  return { request, chat, project, library, projects, targetModDir, restart, rootDir };
}

test("desktop chat drafts and revises one saved project, then builds and installs only on request", async t => {
  const calls = [];
  const { chat, request, project, library, restart } = await fixture(t, {
    modelClient(input) {
      calls.push(input);
      if (input.kind === "chat") return "A roulette wheel could work.";
      const next = structuredClone(input.input.previous ?? project.plan);
      if (input.input.previous) next.effects[1].params.amount++;
      return next;
    },
    getBackend() { calls.push({ kind: "art" }); return "placeholder"; },
  });
  const discussion = await chat.send({ message: "What would fit a casino?" });
  const { conversationId } = discussion;
  const draft = await chat.send({ conversationId, message: "Make that item", maxOutputTokens: 12345 });
  assert.equal(draft.failed, false, draft.messages.at(-1).content);
  const { itemId } = draft;
  assert.match(itemId, /^editor_[a-f0-9]{24}$/);
  assert.equal(draft.conversationId, conversationId);
  assert.equal(draft.editorProject, true);
  assert.equal(draft.buildCurrent, false);
  assert.equal(draft.packageDir, undefined);
  assert.equal(draft.itemType, "active");
  assert.equal(draft.quality, 3);
  assert.equal(draft.name, project.plan.item.name);
  assert.equal(draft.description, project.plan.item.description);
  assert.match(draft.messages.at(-1).content, /wheel, ball, payout flash[\s\S]*use the item[\s\S]*ball landed at tick 60.*3 coins[\s\S]*Sequence/);
  assert.match(draft.messages.at(-1).content, /black \(40%\) → give 3 coins.*\n[\s\S]*Generate assets/);
  assert.deepEqual(calls.map(c => c.kind), ["chat", "plan"]);
  assert.match(calls[1].prompt, /A roulette wheel could work/);
  assert.equal(calls[1].maxOutputTokens, 12345);
  assert.equal(await library.get(itemId), null);
  assert.deepEqual(await restart().list(), [draft]);
  assert.deepEqual(await restart().resume(conversationId), draft);
  await assert.rejects(chat.sync(itemId), /Generate/);
  const pending = await request({ action: "open", itemId });
  assert.deepEqual(pending.files, {});
  pending.plan.item.name = "Lucky Spin";
  pending.plan.layout.ball = [51, 26];
  await request({ action: "save", project: pending });
  const explanation = await chat.send({ itemId, message: "Explain design" });
  assert.match(explanation.messages.at(-1).content, /Lucky Spin/);
  await chat.send({ conversationId, message: "Should we raise the payout?" });
  assert.equal(JSON.parse(calls.at(-1).prompt).item.name, "Lucky Spin");
  const revised = await chat.send({ conversationId, itemId, message: "Increase the coin payout" });
  assert.deepEqual(calls.map(c => c.kind), ["chat", "plan", "chat", "plan"]);
  assert.deepEqual(calls.at(-1).input.previous, pending.plan);
  assert.equal(revised.itemId, itemId);
  assert.equal(revised.messages.length, 10);
  assert.deepEqual(await restart().open(itemId), revised);
  const saved = await request({ action: "open", itemId });
  assert.equal(saved.plan.effects[1].params.amount, 4);
  const built = await request({ action: "generate", project: saved });
  assert.ok(built.built, built.error);
  assert.deepEqual((await library.get(itemId)).messages, revised.messages);
  const opened = await restart().resume(conversationId);
  assert.equal(opened.editorProject, true);
  assert.equal(opened.buildCurrent, true);
  assert.ok(opened.packageDir);
  assert.deepEqual(opened.messages, revised.messages);
  assert.deepEqual(await restart().list(), [opened]);
  const installed = await chat.send({ itemId, conversationId, message: "Install it" });
  assert.ok(installed.installed, installed.messages.at(-1).content);
  assert.equal(installed.buildCurrent, true);
  assert.deepEqual(await restart().resume(conversationId), installed);
  const edit = await chat.send({ itemId, message: "Increase it again" });
  assert.equal(edit.buildCurrent, false);
  assert.equal(edit.previouslyInstalled, true);
  assert.equal(edit.installed, false);
  assert.equal(edit.packageDir, installed.packageDir);
  assert.deepEqual((await request({ action: "open", itemId })).files, built.project.files);
  assert.deepEqual(await restart().resume(conversationId), edit);
  assert.equal((await chat.send({ itemId, message: "Install it" })).failed, true);
  await assert.rejects(restart().sync(itemId), /Generate/);
});

test("a passive bonus missing its sequence drafts and builds in one model call", async t => {
  let calls = 0;
  const { chat, request, projects } = await fixture(t, {
    modelClient() {
      calls++;
      return { item: { name: "Fist", description: "Damage up", type: "passive", quality: 1, charges: 0 },
        effects: [{ id: "damage_boost", kind: "stat_boost", params: { stat: "damage", amount: 1 } }] };
    },
  });
  const draft = await chat.send({ message: "Make a passive item that grants +1 damage while held." });
  assert.equal(draft.failed, false, draft.messages.at(-1).content);
  const project = await projects.get(draft.itemId);
  const [sequence] = project.plan.sequences;
  assert.equal(sequence.trigger, "on_room_enter");
  assert.equal(sequence.cues[0].tick, 0);
  assert.deepEqual(sequence.bindings, [{ cue: sequence.cues[0].id, effect: "damage_boost" }]);
  const built = await request({ action: "generate", project });
  assert.ok(built.built, built.error);
  assert.equal(calls, 1);
});

test("editing the icon preserves cached parts and their descriptions", async t => {
  const renders = [];
  const { chat, request, project, projects } = await fixture(t, {
    modelClient: () => ({ icon: "Circular enamel wheel with a gold rim" }),
    render(input) {
      renders.push(input.part?.id ?? "icon");
      return generatePartArt(input);
    },
  });
  const first = await request({ action: "generate", project });
  assert.ok(first.built, first.error);
  renders.length = 0;
  const result = await chat.send({ itemId: project.itemId, message: "Redesign the wheel icon" });
  assert.equal(result.failed, false, result.messages.at(-1).content);
  const built = await request({ action: "generate", project: await projects.get(project.itemId) });
  assert.ok(built.built, built.error);
  assert.deepEqual(built.project.plan.parts, first.project.plan.parts);
  assert.deepEqual(renders, ["icon"]);
});

test("a wheel polish changes only the visual brief until explicit generation, including after restart", async t => {
  const renders = [], prompts = [];
  const { chat, project, request, restart, projects } = await fixture(t, {
    modelClient(input) {
      prompts.push(input);
      return { wheel: "Round brass ring with engraved trim.", ball: "Ignored", effects: [] };
    },
    render(input) {
      renders.push(input.part?.id ?? "icon");
      return generatePartArt(input);
    },
  });
  const { itemId } = project;
  const first = await request({ action: "generate", project });
  assert.ok(first.built, first.error);
  // Simulate a ball cached by the previous renderer in a saved casino project.
  const { description: style, palette } = project.plan.style;
  const { id, role, size, description } = project.plan.parts[1];
  first.project.hashes.ball = createHash("sha256").update(JSON.stringify({
    artBackend: "placeholder", style, palette, id, role, size, description, slots: [],
  })).digest("hex");
  await projects.put(first.project);
  renders.length = 0;
  const record = await chat.send({ itemId, message: "Can we polish the wheel and make it circular?" });
  assert.equal(record.failed, false, record.messages.at(-1).content);
  assert.match(record.messages.at(-1).content, /wheel.*Generate assets.*stay visible/);
  assert.deepEqual(prompts.map(p => p.kind), ["visual"]);
  assert.deepEqual(prompts[0].input.assets.map(a => a.id), ["wheel"]);
  assert.deepEqual(renders, []);
  assert.equal((await restart().open(itemId)).buildCurrent, false);
  const pending = await projects.get(itemId);
  const expected = structuredClone(first.project.plan);
  expected.parts[0].description = "Round brass ring with engraved trim.";
  assert.deepEqual(pending.plan, expected);
  assert.deepEqual(pending.files, first.project.files);
  assert.equal(pending.hashes.wheel, "0".repeat(64));
  const built = await request({ action: "generate", project: pending });
  assert.ok(built.built, built.error);
  assert.deepEqual(renders, ["wheel"]);
  assert.notEqual(built.project.hashes.wheel, pending.hashes.wheel);
  assert.deepEqual((await restart().open(itemId)).messages, record.messages);
});

test("visual edits exclude locks, reject incomplete replies atomically and never run an unintended build", async t => {
  const calls = [];
  const { chat, project, projects } = await fixture(t, {
    modelClient({ input }) {
      const ids = input.assets.map(a => a.id);
      calls.push(ids);
      return calls.length === 1 ? {} : Object.fromEntries(ids.map(id => [id, "Simple " + id]));
    },
  });
  const { itemId } = project;
  project.plan.parts[0].locked = true;
  await projects.put(project);
  const locked = await chat.send({ itemId, message: "Polish the wheel" });
  assert.equal(locked.turnKind, "chat");
  assert.match(locked.messages.at(-1).content, /Unlock/);
  assert.deepEqual(calls, []);
  const message = "Redesign all of the assets";
  const failed = await chat.send({ itemId, message });
  assert.equal(failed.failed, true);
  assert.deepEqual(await projects.get(itemId), project);
  const retried = await chat.send({ itemId, message: "Retry" });
  assert.equal(retried.failed, false, retried.messages.at(-1).content);
  assert.deepEqual(calls, [["icon", "ball", "payout_flash"], ["icon", "ball", "payout_flash"]]);
  const after = await projects.get(itemId);
  assert.deepEqual(after.plan.parts[0], project.plan.parts[0]);
  assert.deepEqual(after.plan.sequences, project.plan.sequences);
  assert.match(after.plan.style.description, /Icon only: Simple icon/);
  assert.equal(after.plan.parts[1].description, "Simple ball");
});

test("failed plans retry the original text and references and draft-only deletion removes the chat", async t => {
  const calls = [];
  const { chat, request, project, restart, projects } = await fixture(t, {
    modelClient(input) {
      calls.push(input);
      if (calls.length === 1) throw new Error("Offline");
      return project.plan;
    },
  });
  const message = "Create a red wheel";
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: "red" } }).png().toBuffer();
  const failed = await chat.send({ message, references: ["data:image/png;base64," + png.toString("base64")] });
  assert.equal(failed.failed, true);
  assert.equal(failed.itemId, undefined);
  assert.deepEqual(await restart().resume(failed.conversationId), failed);
  const retry = await restart().send({ conversationId: failed.conversationId, message: "Retry" });
  assert.equal(retry.failed, false, retry.messages.at(-1).content);
  assert.deepEqual(calls.map(c => c.input.message), [message, message]);
  assert.ok(calls.every(c => c.images.length === 1 && !c.prompt.includes("base64")));
  assert.equal(retry.messages[0].references.length, 1);
  assert.equal(retry.lastError, undefined);
  assert.deepEqual(await chat.list(), [retry]);
  await request({ action: "delete", itemId: retry.itemId });
  assert.deepEqual(await chat.list(), []);
  await assert.rejects(chat.resume(retry.conversationId), /not found/);
  assert.equal(await projects.get(retry.itemId), null);
});

test("a legacy revision copies the conversation into a new draft and keeps the original package", async t => {
  let prompt;
  const { chat, project, library, rootDir, restart } = await fixture(t, {
    modelClient(input) { prompt = input.prompt; return project.plan; },
  });
  const sample = await readItemPackage(path.resolve(import.meta.dirname, "../content-contract/samples/ember-charm"));
  const packageDir = path.join(rootDir, "legacy");
  await writeItemPackage(packageDir, { spec: sample.spec, xml: sample.xml, lua: sample.lua,
    iconBuffer: await readFile(sample.iconPath) });
  const messages = [{ role: "user", content: "An ember item" }, { role: "assistant", content: "Done" }];
  const legacy = await library.put({ packageDir, itemId: sample.spec.itemId, messages, intent: "Burn nearby enemies" });
  const old = await chat.open(legacy.itemId);
  const draft = await chat.send({ conversationId: old.conversationId, message: "Replace the fire with a wheel" });
  assert.equal(draft.failed, false, draft.messages.at(-1).content);
  assert.match(prompt, /Burn nearby enemies/);
  assert.equal(draft.editorProject, true);
  assert.notEqual(draft.itemId, old.itemId);
  assert.notEqual(draft.conversationId, old.conversationId);
  assert.deepEqual(draft.messages.slice(0, -2), messages);
  assert.deepEqual(await restart().resume(draft.conversationId), draft);
  assert.equal((await chat.list()).length, 2);
  await chat.remove(draft.itemId);
  assert.deepEqual(await restart().resume(old.conversationId), old);
  assert.deepEqual(await library.get(old.itemId), legacy);
  assert.equal((await readItemPackage(legacy.packageDir)).manifestMatches, true);
});

test("casino editor builds and installs through the library, keeps frame edits and removes its project", async t => {
  const { project, request, chat, targetModDir, library, projects } = await fixture(t);
  const { itemId } = project;
  const progress = [];
  const result = await request({ action: "generate", project }, event => progress.push(event));
  assert.ok(result.built, result.error ?? JSON.stringify(result.statuses));
  assert.deepEqual(progress.filter(event => event.status === "ready").map(event => event.id),
    ["icon", "wheel", "ball", "payout_flash"]);
  const saved = await request({ action: "open", itemId });
  assert.deepEqual(saved, result.project);
  const flashes = ["red", "black", "green"].map(id => saved.files[`frames/payout_flash/${id}/0.png`]);
  assert.ok(flashes.every(Boolean));
  assert.equal(new Set(flashes).size, 3);
  saved.plan.effects.find(e => e.id === "coins").params.amount = 6;
  const revision = await request({ action: "generate", project: saved });
  assert.ok(revision.built, revision.error);
  assert.ok(Object.values(revision.statuses).every(entry => entry.status === "unchanged"));
  assert.deepEqual(revision.project.files, saved.files);
  const png = await sharp({ create: { width: 16, height: 16, channels: 4, background: "#e74127" } }).png().toBuffer();
  const [image] = await request({ action: "import", options: {
    images: ["data:image/png;base64," + png.toString("base64")], size: [16, 16],
  } });
  const edited = editArt(saved, { id: "ball", clipId: "idle", index: 0 }, { type: "paint", png: image });
  const locked = await request({ action: "generate", project: edited });
  assert.ok(locked.built, locked.error);
  assert.equal(locked.statuses.ball.status, "locked");
  const installed = await chat.sync(itemId);
  assert.equal(installed.record.installed, true);
  const dir = path.join(targetModDir, "resources/gfx/effects/custom", itemId, "parts");
  const pixel = await sharp(path.join(dir, "ball.png")).raw().toBuffer();
  assert.deepEqual([...pixel.subarray(0, 4)], [231, 65, 39, 255]);
  assert.match(await readFile(path.join(targetModDir, "custom_items", itemId, "item.lua"), "utf8"), /AddCoins\(6\)/);
  await chat.remove(itemId);
  await assert.rejects(readFile(path.join(dir, "wheel.png")), { code: "ENOENT" });
  assert.equal(await library.get(itemId), null);
  assert.equal(await projects.get(itemId), null);
});

test("renaming parts and clips preserves painted frames and invalidates stale handler references", async t => {
  const { project } = await fixture(t);
  const id = "bonus";
  project.plan.effects.push({ id, kind: "custom_lua", params: { summary: "Play the ball", apis: [] } });
  project.files["handlers/bonus.lua"] = 'play("ball", "idle")';
  project.files["sources/ball.png"] = "base";
  project.files["frames/ball/idle/0.png"] = "drawn";
  const next = structuredClone(project.plan);
  next.parts[1].id = "marble";
  const moved = reviseProject(project, next, { from: "ball", part: "marble" });
  const plan = structuredClone(next);
  plan.parts[1].clips[0].id = "orbit";
  const renamed = reviseProject(moved, plan, { from: "idle", part: "marble", clip: "orbit" });
  assert.deepEqual(renamed.files, { "sources/marble.png": "base", "frames/marble/orbit/0.png": "drawn" });
  assert.equal(project.files["frames/ball/idle/0.png"], "drawn");
});

test("generation retains successful nodes after a failure and retries a single asset", async t => {
  const calls = [];
  const { request, project, library } = await fixture(t, { render(options) {
    const id = options.part?.id ?? "icon";
    calls.push(id);
    if (id === "ball" && calls.length === 3) throw new Error("Ball generation failed");
    return generatePartArt(options);
  } });
  const failed = await request({ action: "generate", project });
  assert.equal(failed.built, false);
  assert.equal(failed.statuses.ball.status, "failed");
  assert.equal(await library.get(project.itemId), null);
  const retry = await request({ action: "generate", project: failed.project, only: "ball" });
  assert.equal(retry.statuses.ball.status, "ready");
  const success = await request({ action: "generate", project: retry.project });
  assert.ok(success.built, success.error);
  assert.deepEqual(calls, ["icon", "wheel", "ball", "payout_flash", "ball"]);
});

test("a failed compile preserves the library pointer and a rewritten package cannot pass installation", async t => {
  const { request, project, library, projects, chat, restart } = await fixture(t);
  const result = await request({ action: "generate", project });
  assert.ok(result.built, result.error);
  const before = await library.get(project.itemId);
  const editor = createItemEditor({ projects, library, chat, getBackend: () => "placeholder",
    publish() { throw new Error("Compile failed"); } });
  const failed = await editor({ action: "generate", project: result.project });
  assert.match(failed.error, /Compile failed/);
  assert.deepEqual(await library.get(project.itemId), before);
  assert.equal((await restart().open(project.itemId)).buildCurrent, false);
  await assert.rejects(restart().sync(project.itemId), /Generate/);
  await writeFile(path.join(before.packageDir, "item.lua"), "return {}");
  await writeFile(path.join(before.packageDir, "manifest.json"), JSON.stringify(await computePackageManifest(before.packageDir)));
  await assert.rejects(chat.sync(project.itemId), /differs from the validated editor build/);
});

test("a saved edit or failed single regeneration invalidates the build until a full rebuild", async t => {
  let fail = false;
  const { request, project, chat, restart } = await fixture(t, {
    render(options) {
      if (fail) throw new Error("Offline");
      return generatePartArt(options);
    },
  });
  const { itemId } = project;
  await request({ action: "save", project });
  const [draft] = await chat.list();
  assert.deepEqual(await restart().resume(draft.conversationId), draft);
  const first = await request({ action: "generate", project });
  assert.ok(first.built, first.error);
  const saved = await request({ action: "open", itemId });
  await request({ action: "save", project: saved });
  assert.equal((await restart().open(itemId)).buildCurrent, true);
  saved.plan.effects[1].params.amount = 7;
  await request({ action: "save", project: saved });
  assert.equal((await restart().list())[0].buildCurrent, false);
  await assert.rejects(chat.sync(itemId), /Generate/);
  const second = await request({ action: "generate", project: saved });
  assert.ok(second.built, second.error);
  fail = true;
  const retry = await request({ action: "generate", project: second.project, only: "ball" });
  assert.equal(retry.statuses.ball.status, "failed");
  assert.deepEqual(retry.project, second.project);
  assert.equal((await restart().open(itemId)).buildCurrent, false);
  await assert.rejects(chat.sync(itemId), /Generate/);
});

test("chat drafting shares the editor write guard and never requests custom handlers or art", async t => {
  const calls = [];
  const { request, project, chat } = await fixture(t, {
    modelClient({ kind }) {
      calls.push(kind);
      const next = structuredClone(project.plan);
      Object.assign(next.effects[0], { kind: "custom_lua", params: { summary: "Light up the wheel", apis: [] } });
      return next;
    },
    getBackend() { calls.push("art"); },
    writeHandler() { calls.push("handler"); },
    build() { calls.push("build"); },
  });
  const send = chat.send({ message: "Make the wheel glow" });
  await assert.rejects(request({ action: "save", project }), /Wait/);
  const result = await send;
  assert.equal(result.failed, false, result.messages.at(-1).content);
  assert.match(result.messages.at(-1).content, /Light up the wheel/);
  assert.deepEqual(calls, ["plan"]);
});

test("draft requests use the model only for the plan and reject unsafe IPC input", async t => {
  const requests = [];
  const { project, request, library } = await fixture(t, {
    modelClient(input) { requests.push(input); return JSON.stringify(project.plan); },
    render() { assert.fail("Unexpected image request"); },
  });
  const draft = await request({ action: "draft", project, message: "Make a wheel", fresh: true });
  await request({ action: "draft", project: draft, message: "Add coins" });
  assert.deepEqual(requests.map(r => r.kind), ["plan", "plan"]);
  assert.equal(requests[0].input.previous, null);
  assert.deepEqual(requests[1].input.previous, project.plan);
  assert.equal(await library.get(project.itemId), null);
  await assert.rejects(request({ action: "open", itemId: "../test" }), /ID/);
  await assert.rejects(request({ action: "generate", project, only: "unused" }), /target/);
  await assert.rejects(request({ action: "save", project: { ...project, files: { "../evil": "" } } }), /project file/);
  await assert.rejects(request({ action: "draft", project, message: "Oops", picture: "bad" }), /picture/);
  assert.equal(requests.length, 2);
});

test("editor mutation is guarded by the chat game-session check", async t => {
  const { request, project } = await fixture(t, { getSession: () => ({ state: "running" }) });
  await assert.rejects(request({ action: "save", project }), /Close Isaac/);
  await assert.rejects(request({ action: "generate", project }), /Close Isaac/);
});

test("the offline HTTP adapter sends vision plans and handlers with their own response instructions", async () => {
  const complete = createHttpModelComplete({ apiKey: "offline-test", env: {}, model: "vision",
    fetchImpl: async (_, { body }) => ({ ok: true, json: async () => JSON.parse(body) }) });
  const plan = await complete({ kind: "plan", images: ["test-url"], prompt: "Draft" });
  assert.match(plan.messages[0].content, /item plan/);
  assert.equal(plan.messages[1].content[1].image_url.url, "test-url");
  assert.equal(plan.response_format.type, "json_object");
  const visual = await complete({ kind: "visual", images: ["test-url"], prompt: "Polish the wheel" });
  assert.match(visual.messages[0].content, /pixel art briefs/);
  assert.equal(visual.messages[1].content[1].image_url.url, "test-url");
  const handler = await complete({ kind: "handler", prompt: "Help" });
  assert.match(handler.messages[0].content, /handler body/);
});
