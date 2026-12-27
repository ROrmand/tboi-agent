import assert from "node:assert/strict";
import test from "node:test";
import { loadAssetTemplate, validateAssetTemplate } from "./asset-templates.mjs";

test("fixed asset grids use centered 32px cells and ordered clips", async () => {
  for (const [assetClass, templateId, clips] of [
    ["projectile", "projectile_v1", [["Idle", true, [0]]]],
    ["placed_object", "placed_object_v1", [["Idle", true, [0]], ["Arm", false, [1]]]],
    ["effect", "effect_burst_v1", [["Play", false, [0, 1, 2, 3]]]],
  ]) {
    const template = await loadAssetTemplate(assetClass);
    assert.equal(validateAssetTemplate(template), template);
    assert.deepEqual(template, {
      templateId, assetClass,
      columns: clips.flatMap(([, , indices]) => indices).length,
      rows: 1, cellWidth: 32, cellHeight: 32,
      pivotX: 16, pivotY: 16, fitWidth: 30, fitHeight: 30, fps: 30,
      defaultAnimation: clips[0][0],
      animations: clips.map(([name, loop, indices]) => ({
        name, loop,
        frames: indices.map((index) => ({ index, delay: name === "Play" ? 3 : 1 })),
      })),
    });
  }
});

test("only known asset classes can select a template", async () => {
  for (const value of ["tear", "icon", "../effect_burst_v1", "constructor", ["effect"]]) {
    await assert.rejects(loadAssetTemplate(value), /unsupported assetClass/);
  }
  assert.throws(() => validateAssetTemplate(null), /object/);
});

test("reject mismatched identities, grids, pivots, fit bounds and timing", async () => {
  const template = await loadAssetTemplate("effect");
  for (const [key, value] of Object.entries({
    templateId: "projectile_v1", rows: 2, columns: 3, cellWidth: 31, cellHeight: "32",
    pivotX: -1, pivotY: 32, fitWidth: 0, fitHeight: 33, fps: 60, defaultAnimation: "Idle",
  })) {
    assert.throws(() => validateAssetTemplate({ ...template, [key]: value }), new RegExp(key));
  }
});

test("reject missing, duplicate and malformed animations", async () => {
  const template = await loadAssetTemplate("placed_object");
  const [idle, arm] = template.animations;
  for (const animations of [null, [], [idle], [idle, idle], [idle, null],
    [idle, { ...arm, loop: 1 }], [idle, { ...arm, frames: idle.frames }]]) {
    assert.throws(() => validateAssetTemplate({ ...template, animations }), /Invalid asset template/);
  }
});

test("burst must play once and cover each cell in order with positive delays", async () => {
  const template = await loadAssetTemplate("effect");
  const [play] = template.animations;
  const invalid = (changes) => validateAssetTemplate({
    ...template, animations: [{ ...play, ...changes }],
  });
  assert.throws(() => invalid({ loop: true }), /one-shot/);
  for (const frames of [[], null, play.frames.slice(1), play.frames.toReversed()]) {
    assert.throws(() => invalid({ frames }), /frame/);
  }
  for (const change of [{ index: 4 }, { index: 1 }, { delay: 0 }, { delay: 1.5 }, { delay: "1" }]) {
    const frames = [{ ...play.frames[0], ...change }, ...play.frames.slice(1)];
    assert.throws(() => invalid({ frames }), /index|delay/);
  }
});

test("v2 clips enforce fixed counts, loops and delays", async () => {
  await assert.rejects(loadAssetTemplate("effect", 3), /unsupported version/);
  for (const [id, names, count, delay] of [
    ["projectile", ["Idle"], 8, 2],
    ["placed_object", ["Idle", "Arm"], 12, 2],
    ["effect", ["Play"], 12, 1],
  ]) {
    const template = await loadAssetTemplate(id, 2);
    assert.equal(template.columns, count * names.length);
    assert.equal(template.rows, 1);
    let index = 0;
    assert.deepEqual(template.animations, names.map(name => ({
      name, loop: name !== "Play",
      frames: Array.from({ length: count }, () => ({ index: index++, delay })),
    })));
    const clip = template.animations.at(-1);
    clip.loop = !clip.loop;
    assert.throws(() => validateAssetTemplate(template), /loop|one-shot/);
    clip.loop = !clip.loop;
    clip.frames[0].delay++;
    assert.throws(() => validateAssetTemplate(template), /delay/);
  }
});
