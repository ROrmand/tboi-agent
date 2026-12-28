import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";
import { createItemProjects } from "../bridge/item-project.mjs";
import { createItemLibrary } from "../bridge/item-library.mjs";
import { installChatItem, uninstallChatItem } from "../bridge/item-install.mjs";
import { computePackageManifest } from "../bridge/item-package.mjs";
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
  return { request, chat, project, library, projects, targetModDir };
}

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
  const { request, project, library, projects, chat } = await fixture(t);
  const result = await request({ action: "generate", project });
  assert.ok(result.built, result.error);
  const before = await library.get(project.itemId);
  const editor = createItemEditor({ projects, library, chat, getBackend: () => "placeholder",
    publish() { throw new Error("Compile failed"); } });
  const failed = await editor({ action: "generate", project: result.project });
  assert.match(failed.error, /Compile failed/);
  assert.deepEqual(await library.get(project.itemId), before);
  await writeFile(path.join(before.packageDir, "item.lua"), "return {}");
  await writeFile(path.join(before.packageDir, "manifest.json"), JSON.stringify(await computePackageManifest(before.packageDir)));
  await assert.rejects(chat.sync(project.itemId), /differs from the validated editor build/);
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
  const handler = await complete({ kind: "handler", prompt: "Help" });
  assert.match(handler.messages[0].content, /handler body/);
});
