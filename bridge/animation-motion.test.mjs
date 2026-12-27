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
