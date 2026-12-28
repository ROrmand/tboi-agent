import assert from "node:assert/strict";
import test from "node:test";
import { editArt, paintPixels } from "../workbench/editor/art.mjs";

const project = {
  plan: { parts: [{ id: "wheel", locked: false, source: "generated", clips: [
    { id: "spin", loop: true, frames: [{ ref: 8, delay: 2 }, { ref: 8, delay: 5 }, { ref: 0, delay: 1 }] },
    { id: "end", loop: false, frames: [{ ref: 0, delay: 2 }] },
  ] }] },
  files: { "sources/wheel.png": "base", "frames/wheel/spin/8.png": "shared", "frames/wheel/end/0.png": "end" },
  hashes: { wheel: "a".repeat(64), icon: "b".repeat(64) },
};
const selected = { id: "wheel", clipId: "spin", index: 1 };
const frames = p => p.plan.parts[0].clips[0].frames;
const resolve = p => frames(p).map(({ ref }) => p.files[`frames/wheel/spin/${ref}.png`] ?? p.files["sources/wheel.png"]);

test("pixel edits split shared refs, lock art and preserve other frames, sources and hashes", () => {
  const original = structuredClone(project);
  const edited = editArt(project, selected, { type: "paint", png: "edited" });
  assert.deepEqual(project, original);
  assert.equal(edited.plan.parts[0].locked, true);
  assert.equal(edited.plan.parts[0].source, "imported");
  assert.deepEqual(edited.hashes, { icon: project.hashes.icon });
  assert.deepEqual(resolve(edited), ["shared", "edited", "base"]);
  assert.equal(edited.files["frames/wheel/end/0.png"], "end");
  const unlocked = editArt(edited, selected, { type: "lock", locked: false });
  assert.equal(unlocked.plan.parts[0].locked, false);
  assert.deepEqual(unlocked.files, edited.files);
  const base = editArt(unlocked, { id: "wheel" }, { type: "paint", png: "new" });
  assert.deepEqual(resolve(base), ["shared", "edited", "new"]);
});

test("icon edits clear the generation hash, and explicit unlock makes it eligible again", () => {
  const icon = { id: "icon" };
  const imported = editArt(project, icon, { type: "paint", png: "icon" });
  assert.equal(imported.files["sources/icon.png"], "icon");
  assert.equal(imported.hashes.icon, undefined);
  assert.deepEqual(imported.plan, project.plan);
  const unlocked = editArt(imported, icon, { type: "lock", locked: false });
  assert.match(unlocked.hashes.icon, /^[0-9a-f]{64}$/);
  assert.notEqual(unlocked.hashes.icon, project.hashes.icon);
  assert.equal(editArt(unlocked, icon, { type: "lock", locked: true }).hashes.icon, undefined);
});

test("duplicate, move, retime and delete keep frame order and file ownership aligned", () => {
  const copy = editArt(project, selected, { type: "duplicate" });
  assert.equal(copy.plan.parts[0].locked, true);
  assert.deepEqual(frames(copy)[2], { ref: 1, delay: 5 });
  assert.equal(copy.files["frames/wheel/spin/1.png"], "shared");
  const moved = editArt(copy, { ...selected, index: 3 }, { type: "move", to: 1 });
  assert.deepEqual(resolve(moved), ["shared", "base", "shared", "shared"]);
  const timed = editArt(moved, selected, { type: "delay", delay: 9 });
  assert.deepEqual(frames(timed).map(f => f.delay), [2, 9, 5, 5]);
  const deleted = editArt(timed, { ...selected, index: 0 }, { type: "delete" });
  assert.equal(deleted.files["frames/wheel/spin/8.png"], "shared");
  const last = editArt(deleted, selected, { type: "delete" });
  assert.equal(last.files["frames/wheel/spin/8.png"], undefined);
  assert.equal(last.files["frames/wheel/end/0.png"], "end");
  assert.deepEqual(resolve(last), ["base", "shared"]);
});

test("batch replacement only replaces the selected clip and respects frame and timing bounds", () => {
  const full = editArt(project, selected, { type: "replace", images: Array.from({ length: 32 }, (_, i) => i + "png") });
  assert.equal(full.files["frames/wheel/spin/8.png"], "8png");
  assert.equal(full.files["frames/wheel/end/0.png"], "end");
  assert.deepEqual(frames(full).slice(0, 4).map(f => f.delay), [2, 5, 1, 2]);
  assert.throws(() => editArt(full, selected, { type: "duplicate" }), /32/);
  const one = editArt(full, selected, { type: "replace", images: ["single"] });
  assert.deepEqual(resolve(one), ["single"]);
  assert.equal(one.files["frames/wheel/spin/8.png"], undefined);
  assert.throws(() => editArt(one, { ...selected, index: 0 }, { type: "delete" }), /one frame/);
  for (const delay of [0, -1, 1.1, NaN, 301]) {
    assert.throws(() => editArt(project, selected, { type: "delay", delay }), /delay/);
  }
});

test("pencil interpolates drags, fill stays connected, eraser clears RGBA and no-ops are detectable", () => {
  const image = { width: 5, height: 3, data: new Uint8ClampedArray(5 * 3 * 4) };
  const pixel = (x, y) => [...image.data.slice((y * 5 + x) * 4, (y * 5 + x + 1) * 4)];
  paintPixels(image, "Pencil", "#aacc33", [2, 2], [2, 0]);
  assert.deepEqual(pixel(2, 1), [170, 204, 51, 255]);
  assert.ok(paintPixels(image, "Fill", "#f00215", [0, 0]));
  assert.deepEqual(pixel(1, 2), [240, 2, 21, 255]);
  assert.deepEqual(pixel(4, 0), [0, 0, 0, 0]);
  assert.equal(paintPixels(image, "Fill", "#f00215", [1, 0]), false);
  paintPixels(image, "Eraser", "#ffffff", [2, 1]);
  assert.deepEqual(pixel(2, 1), [0, 0, 0, 0]);
});
