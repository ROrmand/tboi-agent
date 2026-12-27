import test from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { animateSprite, refineFrames } from "./animation-motion.mjs";
import { generatePlaceholderBaseTearBuffer } from "./workbench-art.mjs";

test("animation cycles have distinct poses, a continuous seam and a fading one-shot", async () => {
  const base = await generatePlaceholderBaseTearBuffer();
  for (const assetClass of ["tear", "projectile", "placed_object", "effect"]) {
    const count = ["tear", "projectile"].includes(assetClass) ? 8 : 12;
    const frames = await animateSprite(base, { assetClass, count });
    assert.equal(new Set(frames.map(f => f.toString("base64"))).size, count);
    const masks = await Promise.all(frames.map(f => sharp(f).extractChannel("alpha").raw().toBuffer()));
    if (assetClass === "effect") {
      assert.ok(Math.max(...masks.at(-1)) < 40);
      assert.ok(masks.at(-1).filter(Boolean).length > 4 * masks[0].filter(Boolean).length);
    } else {
      const delta = (a, b) => a.reduce((sum, v, i) => sum + Math.abs(v - b[i]), 0);
      const steps = masks.map((mask, i) => delta(mask, masks.at(i - 1)));
      assert.ok(steps[0] <= 2 * Math.max(...steps.slice(1)));
    }
  }
});

test("procedural motions stay distinct and visible at game resolution", async () => {
  const base = await generatePlaceholderBaseTearBuffer();
  for (const count of [8, 12]) {
    for (const [motion, assetClass, clip] of [
      ["fuse", "projectile", "Idle"],
      ["blast", "effect", "Idle"],
      ["splash", "effect", "Idle"],
      ["puddle", "placed_object", "Idle"],
      ["puddle", "placed_object", "Arm"],
    ]) {
      const frames = await animateSprite(base, { assetClass, count, clip, motion });
      assert.equal(frames.length, count);
      const masks = [];
      const poses = new Set();
      for (const frame of frames) {
        const { width, height, format } = await sharp(frame).metadata();
        assert.deepEqual([width, height, format], [128, 128, "png"]);
        const rgba = await sharp(frame).resize(30, 30, { kernel: "nearest" }).raw().toBuffer();
        poses.add(rgba.toString("hex"));
        const mask = rgba.filter((_, i) => i % 4 === 3);
        assert.ok(mask.some(Boolean) && !mask[0], motion);
        masks.push(mask);
      }
      assert.equal(poses.size, count, motion);
      const area = m => m.filter(Boolean).length;
      const center = 15 * 30 + 15;
      if (motion === "fuse") {
        assert.ok(masks.every(m => m[center] === 255 && area(m) > 160));
      } else if (motion === "puddle") {
        assert.ok(masks.every(m => !m.slice(0, 7 * 30).some(Boolean) && !m.slice(22 * 30).some(Boolean)));
        if (clip === "Arm") assert.ok(area(masks.at(-1)) < area(masks[0]) / 10);
        else assert.ok(masks.every(m => area(m) > 130 && m[center] === 255));
      } else {
        assert.ok(Math.max(...masks.at(-1)) < 40);
        assert.equal(masks.at(-1)[center], 0);
        if (motion === "blast") assert.ok(area(masks[2]) > 2 * area(masks[0]));
        else assert.ok(masks[count / 2].slice(0, 6 * 30).some(Boolean));
      }
    }
  }
  await assert.rejects(animateSprite(base, { assetClass: "effect", count: 8, motion: "unknown" }),
    /Unsupported animation motion/);
});

test("refinement preserves guide alpha, order and seed", async () => {
  const frames = await animateSprite(await generatePlaceholderBaseTearBuffer(), { assetClass: "tear", count: 8 });
  const refined = await refineFrames(frames, async ({ guide, seed }) => {
    assert.equal(seed, 0);
    assert.equal((await sharp(guide).metadata()).width, 512);
    return guide;
  }, { seed: 0 });
  for (const [index, frame] of refined.entries()) {
    const alpha = image => sharp(image).extractChannel("alpha").raw().toBuffer();
    assert.deepEqual(await alpha(frame), await alpha(frames[index]));
  }
});
