import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import { generateAssetFrames } from "./asset-frames.mjs";
import { removeKeyableBackground } from "./workbench-art.mjs";

const input = {
  assetClass: "effect", count: 4, prompt: "private spark", seed: "revision-7",
};

test("offline fixtures are distinct, deterministic and survive background removal", async () => {
  const frames = await generateAssetFrames(input);
  assert.deepEqual(await generateAssetFrames(input), frames);
  assert.equal(new Set(frames.map(frame => frame.toString("base64"))).size, 4);
  for (const frame of frames) {
    const { width, height } = await sharp(frame).metadata();
    assert.deepEqual([width, height], [512, 512]);
    const keyed = await removeKeyableBackground(frame);
    const alpha = await sharp(keyed).extractChannel("alpha").raw().toBuffer();
    assert.equal(alpha[0], 0);
    assert.equal(alpha[256 * 512 + 256], 255);
  }
});

test("ComfyUI gets one still per pose with one stable seed and safe progress", async () => {
  const requests = [];
  const progress = [];
  let ready = 0;
  const options = {
    env: {},
    comfyuiClient: {
      async assertReady() { ready++; },
      async generateImage(request) {
        requests.push(request);
        assert.equal(progress.length, requests.length);
        return Buffer.from([requests.length]);
      },
    },
  };
  const run = seed => generateAssetFrames({
    ...input, seed, backend: "comfyui", options, onProgress: msg => progress.push(msg),
  });
  const frames = await run(input.seed);
  assert.equal(ready, 1);
  assert.deepEqual(frames.map(frame => frame[0]), [1, 2, 3, 4]);
  assert.deepEqual(progress, [1, 2, 3, 4].map(i => `Generating effect frame ${i} of 4`));
  assert.equal(new Set(requests.map(req => req.prompt)).size, 4);
  for (const req of requests) {
    assert.deepEqual([req.width, req.height], [512, 512]);
    assert.match(req.prompt, /private spark.*solid white background.*no spritesheet.*no grid.*no text/);
    assert.ok(Number.isSafeInteger(req.seed));
    assert.equal(req.seed, requests[0].seed);
  }
  await run(input.seed);
  await run("another revision");
  assert.equal(requests[4].seed, requests[0].seed);
  assert.notEqual(requests[8].seed, requests[0].seed);
});

test("Nebius uses the still request path for both placed object poses", async () => {
  const requests = [];
  await generateAssetFrames({
    ...input, assetClass: "placed_object", count: 2, backend: "nebius",
    options: { nebiusClient: { async generateImage(request) {
      requests.push(request);
      return Buffer.from([1]);
    } } },
  });
  assert.equal(requests.length, 2);
  assert.match(requests[0].prompt, /unlit/);
  assert.match(requests[1].prompt, /armed/);
  assert.equal(requests[0].seed, requests[1].seed);
  assert.ok(Number.isInteger(requests[0].seed));
});

test("fixed counts and string inputs are checked before generation", async () => {
  for (const invalid of [{ assetClass: "constructor" }, { count: 3 }, { seed: 123 }, { prompt: " " }]) {
    await assert.rejects(generateAssetFrames({ ...input, ...invalid }), { code: "INVALID_ASSET_FRAMES" });
  }
  const frames = await generateAssetFrames({ ...input, assetClass: "projectile", count: 1 });
  assert.equal(frames.length, 1);
});

test("v2 reuses one keyed still for both placed object clips", async () => {
  const still = await sharp({
    create: { width: 8, height: 8, channels: 4, background: "white" },
  }).composite([{ input: { create: { width: 4, height: 4, channels: 4, background: "red" } } }])
    .png().toBuffer();
  let requests = 0;
  const clips = [];
  const bases = [];
  const options = {
    nebiusClient: { async generateImage() { requests++; return still; } },
    async animateSprite(base, clip) {
      bases.push(base);
      clips.push(clip);
      return Array(clip.count).fill(base);
    },
  };
  const params = { ...input, assetClass: "placed_object", count: 24, backend: "nebius", options };
  const frames = await generateAssetFrames(params);
  assert.equal(requests, 1);
  assert.equal(frames.length, 24);
  assert.deepEqual(clips, ["Idle", "Arm"].map(clip => ({ assetClass: "placed_object", count: 12, clip })));
  assert.equal(bases[0], bases[1]);
  const alpha = await sharp(bases[0]).extractChannel("alpha").raw().toBuffer();
  assert.equal(alpha[0], 0);
  assert.equal(alpha[36], 255);
  options.animateSprite = async () => [];
  await assert.rejects(generateAssetFrames(params), { code: "INVALID_ASSET_FRAMES" });
});

test("opt-in ComfyUI refinement uses one seed and falls back to the entire original sequence", async () => {
  const still = await sharp({ create: { width: 32, height: 32, channels: 4, background: "white" } })
    .composite([{ input: { create: { width: 16, height: 16, channels: 4, background: "red" } } }])
    .png().toBuffer();
  const seeds = [];
  const options = {
    env: { COMFYUI_ANIMATION_REFINE: "1" },
    comfyuiClient: {
      async assertReady() {},
      async generateImage({ guide, seed }) {
        if (!guide) return still;
        seeds.push(seed);
        if (seeds.length === 3) throw new Error("offline");
        return still;
      },
    },
  };
  const request = { ...input, count: 12, backend: "comfyui", options };
  const fallback = await generateAssetFrames(request);
  assert.equal(seeds.length, 3);
  assert.equal(new Set(seeds).size, 1);
  options.refineAnimation = false;
  assert.deepEqual(fallback, await generateAssetFrames(request));
  assert.equal(seeds.length, 3);
});
