import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";
import sample from "../content-contract/plans/casino-wheel.json" with { type: "json" };
import { assertProject, createItemProjects } from "./item-project.mjs";

const itemId = "editor_123";
const hash = "a1".repeat(32);

function draft(name = "Wheel") {
  const plan = structuredClone(sample);
  plan.item.name = name;
  return { itemId, plan, files: {}, hashes: {} };
}

async function fixture(t) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "item-project-"));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  return { rootDir, dir: path.join(rootDir, "projects", itemId), store: createItemProjects({ rootDir }) };
}

async function png(width) {
  const bytes = await sharp({ create: { width, height: width, channels: 4, background: "#ab1245ff" } }).png().toBuffer();
  return "data:image/png;base64," + bytes.toString("base64");
}

test("drafts and sparse art, handlers, hashes and sketches round trip as editable files", async t => {
  const { rootDir, dir, store } = await fixture(t);
  assert.equal(await store.get(itemId), null);
  const project = draft();
  const effect = project.plan.effects[0];
  effect.kind = "custom_lua";
  effect.params = { summary: "Play the wheel animation", apis: [] };
  assert.equal(await assertProject(project), project);
  assert.deepEqual(await store.put(project), project);
  assert.deepEqual(await store.get(itemId), project);

  project.sketch = { shapes: [{ id: "label", kind: "text", x: 10, y: 10, label: "Spin" }], connections: [] };
  project.files = {
    "sources/icon.png": await png(32),
    "sources/ball.png": await png(16),
    "frames/wheel/spin/0.png": await png(64),
    [`handlers/${effect.id}.lua`]: 'play("wheel", "spin")',
  };
  project.hashes = { icon: hash, ball: hash, [effect.id]: hash };
  await store.put(project);
  const reopened = createItemProjects({ rootDir });
  assert.deepEqual(await reopened.list(), [{ itemId, name: "Wheel" }]);
  assert.deepEqual(await reopened.get(itemId), project);
  for (const key of ["plan", "sketch"]) {
    assert.deepEqual(JSON.parse(await readFile(path.join(dir, key + ".json"))), project[key]);
  }
  for (const [key, value] of Object.entries(project.files)) {
    const bytes = await readFile(path.join(dir, key));
    assert.equal(key.endsWith(".png") ? "data:image/png;base64," + bytes.toString("base64") : bytes.toString(), value);
  }
  await reopened.put(draft("Revised"));
  assert.deepEqual(await store.get(itemId), draft("Revised"));
  assert.deepEqual(JSON.parse(await readFile(path.join(dir, "history/1.json"))), project);
  await store.remove(itemId);
  await store.remove(itemId);
  assert.deepEqual(await reopened.list(), []);
  assert.equal(await reopened.get(itemId), null);
});

test("validates the whole project before replacing a good draft", async t => {
  const { store } = await fixture(t);
  const original = draft();
  await store.put(original);
  const ball = await png(16);
  const corrupt = Buffer.from(ball.split(",")[1], "base64");
  corrupt[corrupt.length - 1] ^= 1;
  const invalid = [
    { extra: true }, { files: [] }, { hashes: null }, { sketch: { shapes: [], connections: [null] } },
    { plan: { ...original.plan, schemaVersion: 99 } },
    { hashes: { missing: hash } }, { hashes: { ball: "bad" } },
    ...["../icon.png", "sources\\ball.png", "sources/missing.png", "frames/ball/idle/1.png",
      "frames/ball/idle/00.png", "frames/ball/other/0.png", "handlers/coins.lua", "sources/icon.png"]
      .map(key => ({ files: { [key]: ball } })),
    ...[null, "file:///icon.png", ball + "!", ball.slice(0, -16), ball.replace("png", "jpeg"),
      "data:image/png;base64," + corrupt.toString("base64")]
      .map(value => ({ files: { "sources/ball.png": value } })),
  ];
  for (const changes of invalid) await assert.rejects(store.put({ ...draft("Bad"), ...changes }));
  const unsafe = draft();
  const effect = unsafe.plan.effects[0];
  effect.kind = "custom_lua";
  effect.params = { summary: "Custom payout", apis: [] };
  unsafe.files[`handlers/${effect.id}.lua`] = "mod:AddCallback()";
  await assert.rejects(store.put(unsafe), /handler/i);
  for (const id of ["../library", "con", "constructor", "foo/bar"]) {
    await assert.rejects(store.put({ ...draft(), itemId: id }));
    await assert.rejects(store.get(id));
    await assert.rejects(store.remove(id));
  }
  assert.deepEqual(await store.get(itemId), original);
});

test("project metadata stays outside editable snapshots and detects a changed plan on disk", async t => {
  const { store, dir, rootDir } = await fixture(t);
  const project = draft();
  const conversationId = "item-" + itemId;
  await store.put(project, { conversationId });
  await store.recordBuild(project, hash);
  const reopened = createItemProjects({ rootDir });
  assert.deepEqual(await reopened.describe(itemId), { plan: project.plan, conversationId, buildHash: hash });
  await reopened.put(project);
  assert.deepEqual(JSON.parse(await readFile(path.join(dir, "history/1.json"))), project);
  assert.equal((await reopened.describe(itemId)).buildHash, hash);
  const edited = draft("Changed");
  await writeFile(path.join(dir, "plan.json"), JSON.stringify(edited.plan));
  assert.deepEqual(await reopened.describe(itemId), { plan: edited.plan, conversationId, buildHash: null });
  await reopened.clearBuild(itemId);
  await reopened.recordBuild(edited, hash);
  edited.files["sources/ball.png"] = await png(16);
  await reopened.put(edited);
  assert.deepEqual(await reopened.describe(itemId), { plan: edited.plan, conversationId, buildHash: null });
});

test("queues concurrent saves, captures inputs and retains exactly five previous revisions", async t => {
  const { store, rootDir, dir } = await fixture(t);
  const other = createItemProjects({ rootDir });
  await Promise.all(Array.from({ length: 8 }, (_, i) => {
    const project = draft("Wheel " + i);
    const save = (i % 2 ? store : other).put(project);
    project.plan.item.name = "Changed";
    return save;
  }));
  assert.deepEqual(await store.get(itemId), draft("Wheel 7"));
  const history = path.join(dir, "history");
  assert.equal((await readdir(history)).length, 5);
  for (let i = 1; i <= 5; i++) {
    assert.deepEqual(JSON.parse(await readFile(path.join(history, i + ".json"))), draft("Wheel " + (7 - i)));
  }
});

test("recovers an interrupted swap and preserves the previous project if staging fails", async t => {
  const { rootDir, dir, store } = await fixture(t);
  await store.put(draft());
  await rename(dir, path.join(rootDir, "projects", ".previous-" + itemId));
  assert.deepEqual(await createItemProjects({ rootDir }).list(), [{ itemId, name: "Wheel" }]);
  await mkdir(path.join(dir, "history/1.json"));
  await assert.rejects(store.put(draft("Should fail")), /snapshot/);
  assert.deepEqual(await store.get(itemId), draft());
  assert.deepEqual(await readdir(path.dirname(dir)), [itemId]);
});

test("rejects tampered PNGs and linked project, asset and storage directories", async t => {
  const { rootDir, dir, store } = await fixture(t);
  await store.put({ ...draft(), files: { "sources/ball.png": await png(16) } });
  await writeFile(path.join(dir, "sources/ball.png"), "broken");
  await assert.rejects(store.get(itemId), /PNG/);
  await rename(path.join(dir, "sources"), path.join(rootDir, "external"));
  await symlink(path.join(rootDir, "external"), path.join(dir, "sources"), "junction");
  await assert.rejects(store.get(itemId), /Unsafe/);
  await assert.rejects(store.put(draft()), /Unsafe/);
  await symlink(rootDir, path.join(rootDir, "projects", "linked"), "junction");
  await assert.rejects(store.remove("linked"), /Unsafe/);
  await rename(path.dirname(dir), path.join(rootDir, "old"));
  await symlink(rootDir, path.join(rootDir, "projects"), "junction");
  await assert.rejects(store.put(draft()), /Unsafe/);
  assert.equal(await readFile(path.join(rootDir, "external", "ball.png"), "utf8"), "broken");
});
