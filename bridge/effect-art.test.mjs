import assert from "node:assert/strict";
import test from "node:test";
import { buildEffectArt, normalizeArtNeeds } from "./effect-art.mjs";

test("icons and custom tears need no additional modules or files", async () => {
  const assets = normalizeArtNeeds({
    artNeeds: ["icon", "item icon", "collectible", "pedestal", "custom tear sprites"],
    hasCustomTears: true,
  });
  assert.deepEqual(assets, []);
  assert.deepEqual(await buildEffectArt({ assets }), { effectAssets: [], extraFiles: {} });
});

test("normalize aliases once per class and keep descriptions in prompts", () => {
  const intent = {
    name: "Echo",
    artDirection: "Violet",
    artNeeds: ["icon", "Planted device", "placed_object", "effect-animation: pulse", "projectile"],
  };
  assert.deepEqual(normalizeArtNeeds(intent), [
    { assetClass: "placed_object", prompt: "Violet. Echo. Planted device" },
    { assetClass: "effect", prompt: "Violet. Echo. effect-animation: pulse" },
    { assetClass: "projectile", prompt: "Violet. Echo. projectile" },
  ]);

  assert.deepEqual(
    normalizeArtNeeds({ name: "   ", artDirection: "", artNeeds: ["effect"] }),
    [{ assetClass: "effect", prompt: "effect" }],
  );
});

test("reject unsupported art and unsafe or duplicate IDs before generation", async () => {
  const error = { code: "UNSUPPORTED_ART" };
  for (const intent of [
    null,
    [],
    { artNeeds: null },
    { artNeeds: [] },
    { artNeeds: [null] },
    { artNeeds: ["   "] },
    { artNeeds: ["a\0b"] },
    { artNeeds: ["x".repeat(257)] },
    { artNeeds: Array.from({ length: 13 }, () => "icon") },
    { artNeeds: ["tear"], hasCustomTears: false },
    { artNeeds: ["planted_object"] },
    { artNeeds: ["icon", "costume"] },
    { artNeeds: ["../effect"] },
    { artNeeds: ["fire tear"], hasCustomTears: true },
  ]) {
    assert.throws(() => normalizeArtNeeds(intent), error);
  }

  for (const options of [
    null,
    [],
    { assets: null },
    { assets: [], backend: "unknown" },
    { assets: [], onProgress: "not-a-function" },
  ]) {
    await assert.rejects(buildEffectArt(options), error);
  }

  const valid = { assetClass: "effect", prompt: "pulse" };
  for (const invalid of [
    null,
    valid,
    { ...valid, assetClass: "planted_object" },
    { ...valid, assetClass: "../effect" },
    { ...valid, assetClass: "icon" },
    { ...valid, prompt: "" },
    { ...valid, prompt: "   " },
    { ...valid, prompt: "bad\0prompt" },
  ]) {
    await assert.rejects(
      buildEffectArt({ assets: [valid, invalid], loadAssetTemplate: assert.fail }),
      error,
    );
  }
});

test("validate template, generated frames, and packed output boundaries", async () => {
  const assets = [{ assetClass: "effect", prompt: "spark" }];
  const okTemplate = { assetClass: "effect", columns: 2, rows: 1 };
  const okFrames = [Buffer.from("f1"), Buffer.from("f2")];

  for (const badTemplate of [
    null,
    { assetClass: "projectile", columns: 2, rows: 1 },
    { assetClass: "effect", columns: 0, rows: 1 },
    { assetClass: "effect", columns: 2, rows: 1.5 },
  ]) {
    await assert.rejects(
      buildEffectArt({
        assets,
        loadAssetTemplate: async () => badTemplate,
        generateAssetFrames: assert.fail,
        packAssetFrames: assert.fail,
      }),
      { code: "INVALID_ASSET_TEMPLATE" },
    );
  }

  for (const badFrames of [
    null,
    [Buffer.from("f1")],
    [Buffer.from("f1"), Buffer.alloc(0)],
    [Buffer.from("f1"), "not-bytes"],
  ]) {
    await assert.rejects(
      buildEffectArt({
        assets,
        loadAssetTemplate: async () => okTemplate,
        generateAssetFrames: async () => badFrames,
        packAssetFrames: assert.fail,
      }),
      { code: "INVALID_ASSET_FRAMES" },
    );
  }

  for (const badPacked of [
    null,
    { atlasBuffer: Buffer.alloc(0), anm2Xml: "<AnimatedActor/>" },
    { atlasBuffer: Buffer.from("png"), anm2Xml: "" },
    { atlasBuffer: Buffer.from("png"), anm2Xml: "<AnimatedActor/>\0" },
  ]) {
    await assert.rejects(
      buildEffectArt({
        assets,
        loadAssetTemplate: async () => okTemplate,
        generateAssetFrames: async () => okFrames,
        packAssetFrames: async () => badPacked,
      }),
      { code: "INVALID_PACKED_ASSET" },
    );
  }
});

test("generate in template order and package plain object Buffer files with safe progress", async () => {
  const assets = normalizeArtNeeds({
    artNeeds: ["projectile", "planted device", "effect animation"],
  });
  const counts = { projectile: 1, placed_object: 2, effect: 4 };
  const progress = [];
  const { effectAssets, extraFiles } = await buildEffectArt({
    assets,
    backend: "comfyui",
    seed: 0,
    onProgress: async (message) => progress.push(message),
    loadAssetTemplate: async (assetClass) => ({
      assetClass,
      columns: counts[assetClass],
      rows: 1,
    }),
    async generateAssetFrames({ assetClass, count, prompt, backend, seed, onProgress }) {
      assert.equal(count, counts[assetClass]);
      assert.equal(prompt, assets.find((asset) => asset.assetClass === assetClass).prompt);
      assert.equal(backend, "comfyui");
      assert.equal(seed, 0);
      for (let i = 0; i < count; i++) await onProgress(`private prompt: ${prompt}`);
      return Array.from({ length: count }, () => Buffer.from(assetClass));
    },
    async packAssetFrames({ template, frames, id }) {
      assert.equal(template.assetClass, id);
      assert.equal(frames.length, counts[id]);
      return {
        atlasBuffer: new Uint8Array(frames[0]),
        anm2Xml: "<AnimatedActor/>",
      };
    },
  });

  const expectedFiles = {};
  assert.deepEqual(
    effectAssets,
    Object.keys(counts).map((id) => {
      const atlas = `effects/${id}.png`;
      const anm2 = `effects/${id}.anm2`;
      expectedFiles[atlas] = Buffer.from(id);
      expectedFiles[anm2] = Buffer.from("<AnimatedActor/>");
      return { id, atlas, anm2 };
    }),
  );
  assert.equal(Object.getPrototypeOf(extraFiles), Object.prototype);
  assert.deepEqual(extraFiles, expectedFiles);
  for (const value of Object.values(extraFiles)) {
    assert.equal(Buffer.isBuffer(value), true);
  }
  assert.equal(progress.length, 10);
  assert.ok(progress.every((message) => !message.includes("private")));
  assert.deepEqual(progress.slice(-2), [
    "Generating effect frame 4 of 4",
    "Packing effect frames",
  ]);
});
