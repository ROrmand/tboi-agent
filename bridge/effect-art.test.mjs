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

test("builds select v2 grids and preserve motion across clips in one row", async () => {
  const ids = ["projectile", "placed_object", "effect"];
  const sharp = (await import("sharp")).default;
  const sprite = async (left, width) => sharp({
    create: { width: 32, height: 32, channels: 4, background: "transparent" },
  }).composite([{
    input: { create: { width, height: 10, channels: 4, background: "red" } }, left, top: 11,
  }]).png().toBuffer();
  const first = await sprite(1, 5);
  const last = await sprite(21, 10);
  const { extraFiles } = await buildEffectArt({
    assets: ids.map(assetClass => ({ assetClass, prompt: "spark" })),
    async generateAssetFrames({ count }) {
      return [...Array(count - 1).fill(first), last];
    },
  });
  for (const [id, count, names, duration] of [
    ["projectile", 8, ["Idle"], 16],
    ["placed_object", 24, ["Idle", "Arm"], 24],
    ["effect", 12, ["Play"], 12],
  ]) {
    const xml = extraFiles[`effects/${id}.anm2`].toString();
    assert.match(xml, /Fps="30"/);
    for (const name of names) {
      assert.ok(xml.includes(`<Animation Name="${name}" FrameNum="${duration}" Loop="${name !== "Play"}">`));
    }
    const crops = [...xml.matchAll(/XCrop="(\d+)" YCrop="0"/g)];
    assert.deepEqual(crops.map(match => Number(match[1])), Array.from({ length: count }, (_, i) => i * 32));
    const { data, info } = await sharp(extraFiles[`effects/${id}.png`])
      .extractChannel("alpha").raw().toBuffer({ resolveWithObject: true });
    assert.deepEqual([info.width, info.height], [count * 32, 32]);
    const row = data.subarray(16 * info.width, 17 * info.width);
    assert.deepEqual([...row.subarray(0, 32).keys()].filter(x => row[x]), [1, 2, 3, 4, 5]);
    assert.deepEqual([...row.subarray(-32).keys()].filter(x => row.at(x - 32)),
      Array.from({ length: 10 }, (_, i) => 21 + i));
  }
});
