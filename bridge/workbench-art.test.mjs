import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";
import { writeItemPackage } from "./item-package.mjs";
import { validateItemPackage } from "./item-validate.mjs";
import {
  generatePlaceholderBaseTearBuffer,
  generatePlaceholderIconBuffer,
  generateWorkbenchArt,
  loadRegularTearTemplate,
  packAnimatedTearAtlas,
  packRegularTearAtlas,
  removeKeyableBackground,
  validateRegularTearTemplate,
} from "./workbench-art.mjs";

async function makeFixtureTearWithSolidBackground({
  size = 64,
  bg = { r: 255, g: 255, b: 255 },
  body = { r: 65, g: 155, b: 235 },
  outline = { r: 20, g: 24, b: 36 },
} = {}) {
  const raw = Buffer.alloc(size * size * 4, 0);
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;
  const outerR = size * 0.34;
  const innerR = size * 0.28;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const dist = Math.hypot(x - cx, y - cy);
      if (dist > outerR) {
        raw[idx] = bg.r;
        raw[idx + 1] = bg.g;
        raw[idx + 2] = bg.b;
        raw[idx + 3] = 255;
      } else if (dist > innerR) {
        raw[idx] = outline.r;
        raw[idx + 1] = outline.g;
        raw[idx + 2] = outline.b;
        raw[idx + 3] = 255;
      } else {
        // Interior pure white specular highlight to verify flood-fill keying preserves it.
        const shineDist = Math.hypot(x - (cx - size * 0.1), y - (cy - size * 0.1));
        if (shineDist <= size * 0.06) {
          raw[idx] = 255;
          raw[idx + 1] = 255;
          raw[idx + 2] = 255;
          raw[idx + 3] = 255;
        } else {
          raw[idx] = body.r;
          raw[idx + 1] = body.g;
          raw[idx + 2] = body.b;
          raw[idx + 3] = 255;
        }
      }
    }
  }

  return sharp(raw, { raw: { width: size, height: size, channels: 4 } })
    .png({ compressionLevel: 9, palette: false, adaptiveFiltering: false })
    .toBuffer();
}

test("content-contract/tear-template.json satisfies all verified regular-tear template invariants", async () => {
  const template = await loadRegularTearTemplate();

  assert.equal(template.schemaVersion, 1);
  assert.equal(template.templateId, "regular_tear_v1");
  assert.equal(template.sourceAnm2, "002.000_tear.anm2");
  assert.equal(template.sourceAtlas, "bulletatlas.png");
  assert.equal(template.atlasWidth, 256);
  assert.equal(template.atlasHeight, 64);
  assert.equal(template.cellWidth, 32);
  assert.equal(template.cellHeight, 32);
  assert.equal(template.frameDuration, 15);
  assert.equal(template.defaultAnimation, "RegularTear6");
  assert.equal(template.variants.length, 13);

  for (let i = 0; i < 13; i++) {
    const v = template.variants[i];
    assert.equal(v.name, `RegularTear${i + 1}`);
    assert.equal(v.cellIndex, i);
    const expectedRow = i < 8 ? 0 : 1;
    const expectedCol = i < 8 ? i : i - 8;
    assert.equal(v.row, expectedRow);
    assert.equal(v.col, expectedCol);
    assert.equal(v.xCrop, expectedCol * 32);
    assert.equal(v.yCrop, expectedRow * 32);
    assert.equal(v.pivotX, 16);
    assert.equal(v.pivotY, 16);
    if (i > 0) {
      assert.ok(v.fitWidth >= template.variants[i - 1].fitWidth);
      assert.ok(v.fitHeight >= template.variants[i - 1].fitHeight);
    }
  }

  assert.equal(template.variants[0].fitWidth, 6);
  assert.equal(template.variants[0].fitHeight, 6);
  assert.equal(template.variants[12].fitWidth, 26);
  assert.equal(template.variants[12].fitHeight, 25);

  assert.throws(
    () => validateRegularTearTemplate({ ...template, defaultAnimation: "RegularTear1" }),
    /defaultAnimation/,
  );
  assert.throws(
    () => validateRegularTearTemplate({ ...template, variants: template.variants.slice(0, 12) }),
    /13 variants/,
  );
});

test("removeKeyableBackground strips solid white and chroma backgrounds while preserving interior highlights and transparent sprites", async () => {
  const whiteBgFixture = await makeFixtureTearWithSolidBackground({
    size: 64,
    bg: { r: 255, g: 255, b: 255 },
  });
  const keyedWhite = await removeKeyableBackground(whiteBgFixture);
  const { data: wData, info: wInfo } = await sharp(keyedWhite)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  // All 4 corners must be transparent (alpha 0) with zeroed RGB.
  for (const [x, y] of [
    [0, 0],
    [wInfo.width - 1, 0],
    [0, wInfo.height - 1],
    [wInfo.width - 1, wInfo.height - 1],
  ]) {
    const idx = (y * wInfo.width + x) * 4;
    assert.equal(wData[idx + 3], 0, `corner (${x},${y}) should be transparent`);
  }

  // Center pixel must remain opaque.
  const centerIdx = (32 * wInfo.width + 32) * 4;
  assert.equal(wData[centerIdx + 3], 255);

  // Interior white highlight pixel must remain opaque (not eaten by background flood fill).
  const shineX = Math.round(31.5 - 6.4);
  const shineY = Math.round(31.5 - 6.4);
  const shineIdx = (shineY * wInfo.width + shineX) * 4;
  assert.equal(wData[shineIdx], 255);
  assert.equal(wData[shineIdx + 1], 255);
  assert.equal(wData[shineIdx + 2], 255);
  assert.equal(wData[shineIdx + 3], 255);

  // Chroma green background must also key cleanly.
  const greenBgFixture = await makeFixtureTearWithSolidBackground({
    size: 64,
    bg: { r: 0, g: 255, b: 0 },
  });
  const keyedGreen = await removeKeyableBackground(greenBgFixture);
  const { data: gData } = await sharp(keyedGreen)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  assert.equal(gData[3], 0, "top-left green corner should be keyed out");
  assert.equal(gData[(32 * 64 + 32) * 4 + 3], 255, "sprite center should remain intact");

  // Already-transparent placeholder sprite must remain intact.
  const transparentTear = await generatePlaceholderBaseTearBuffer({
    name: "Frost Tear",
    prompt: "chilling blue orb",
    quality: 3,
    seed: "alpha-keep",
  });
  const preserved = await removeKeyableBackground(transparentTear);
  const [origRaw, presRaw] = await Promise.all([
    sharp(transparentTear).ensureAlpha().raw().toBuffer(),
    sharp(preserved).ensureAlpha().raw().toBuffer(),
  ]);
  assert.equal(Buffer.compare(origRaw, presRaw), 0);
});

test("packRegularTearAtlas is byte-deterministic and keeps every cell strictly inside its measured variant bounds", async () => {
  const fixture = await makeFixtureTearWithSolidBackground({ size: 64 });
  const template = await loadRegularTearTemplate();

  const run1 = await packRegularTearAtlas(fixture);
  const run2 = await packRegularTearAtlas(fixture);
  const run3 = await packRegularTearAtlas(fixture);

  assert.equal(run1.width, 256);
  assert.equal(run1.height, 64);
  assert.equal(run1.variants.length, 13);

  // Identical hashes, PNG bytes, ANM2 XML, and raw pixels across repeated runs.
  assert.equal(run1.pixelsSha256, run2.pixelsSha256);
  assert.equal(run2.pixelsSha256, run3.pixelsSha256);
  assert.equal(run1.atlasSha256, run2.atlasSha256);
  assert.equal(run2.atlasSha256, run3.atlasSha256);
  assert.equal(run1.anm2Sha256, run2.anm2Sha256);
  assert.equal(run2.anm2Sha256, run3.anm2Sha256);
  assert.equal(Buffer.compare(run1.atlasBuffer, run2.atlasBuffer), 0);
  assert.equal(Buffer.compare(run2.atlasBuffer, run3.atlasBuffer), 0);
  assert.equal(run1.anm2Xml, run2.anm2Xml);
  assert.equal(run2.anm2Xml, run3.anm2Xml);

  const [raw1, raw2] = await Promise.all([
    sharp(run1.atlasBuffer).ensureAlpha().raw().toBuffer(),
    sharp(run2.atlasBuffer).ensureAlpha().raw().toBuffer(),
  ]);
  assert.equal(Buffer.compare(raw1, raw2), 0);

  // Verify every cell 1–13 independently on decoded RGBA pixels.
  for (let i = 0; i < template.variants.length; i++) {
    const tv = template.variants[i];
    const mv = run1.variants[i];
    assert.equal(mv.name, tv.name);
    assert.ok(mv.opaquePixels > 0, `${tv.name} must contain non-transparent pixels`);

    let minX = 32;
    let minY = 32;
    let maxX = -1;
    let maxY = -1;
    for (let cy = 0; cy < 32; cy++) {
      for (let cx = 0; cx < 32; cx++) {
        const ax = tv.xCrop + cx;
        const ay = tv.yCrop + cy;
        const alpha = raw1[(ay * 256 + ax) * 4 + 3];
        if (alpha > 0) {
          if (cx < minX) minX = cx;
          if (cx > maxX) maxX = cx;
          if (cy < minY) minY = cy;
          if (cy > maxY) maxY = cy;
        }
      }
    }

    assert.ok(maxX >= minX && maxY >= minY, `${tv.name} cell must not be empty`);
    const measuredW = maxX - minX + 1;
    const measuredH = maxY - minY + 1;
    assert.ok(
      measuredW <= tv.fitWidth,
      `${tv.name} width ${measuredW} exceeds fitWidth ${tv.fitWidth}`,
    );
    assert.ok(
      measuredH <= tv.fitHeight,
      `${tv.name} height ${measuredH} exceeds fitHeight ${tv.fitHeight}`,
    );

    const expectedBoxLeft = Math.floor((32 - tv.fitWidth) / 2);
    const expectedBoxTop = Math.floor((32 - tv.fitHeight) / 2);
    assert.ok(minX >= expectedBoxLeft, `${tv.name} minX ${minX} < boxLeft ${expectedBoxLeft}`);
    assert.ok(
      maxX < expectedBoxLeft + tv.fitWidth,
      `${tv.name} maxX ${maxX} >= boxRight ${expectedBoxLeft + tv.fitWidth}`,
    );
    assert.ok(minY >= expectedBoxTop, `${tv.name} minY ${minY} < boxTop ${expectedBoxTop}`);
    assert.ok(
      maxY < expectedBoxTop + tv.fitHeight,
      `${tv.name} maxY ${maxY} >= boxBottom ${expectedBoxTop + tv.fitHeight}`,
    );

    assert.equal(mv.measuredBounds.width, measuredW);
    assert.equal(mv.measuredBounds.height, measuredH);
  }

  // Unused cells on row 1 (cols 5..7 -> xCrop 160..255, y 32..63) must remain fully transparent.
  for (let y = 32; y < 64; y++) {
    for (let x = 160; x < 256; x++) {
      const alpha = raw1[(y * 256 + x) * 4 + 3];
      assert.equal(alpha, 0, `unused cell pixel (${x},${y}) must be transparent`);
    }
  }
});

test("animated tears keep motion aligned across all 13 rows and eight ANM2 crops", async () => {
  const frames = await Promise.all(Array.from({ length: 8 }, (_, col) => {
    const data = Buffer.alloc(24 * 24 * 4);
    for (let y = 4; y < 20; y++) {
      for (let x = 1 + col; x < 17 + col; x++) {
        data.writeUInt32BE(((col + 1) << 24) + 255, (y * 24 + x) * 4);
      }
    }
    return sharp(data, { raw: { width: 24, height: 24, channels: 4 } }).png().toBuffer();
  }));
  const packed = await packAnimatedTearAtlas(frames);
  assert.equal(packed.templateId, "regular_tear_v2");
  const { data, info } = await sharp(packed.atlasBuffer).raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height], [256, 416]);
  const animations = packed.anm2Xml.match(/<Animation Name=.*?<\/Animation>/gs);
  assert.equal(animations.length, 13);
  const original = await loadRegularTearTemplate();
  for (const [row, xml] of animations.entries()) {
    const { name, fitWidth, fitHeight } = original.variants[row];
    assert.ok(xml.includes(`Name="${name}" FrameNum="16" Loop="true"`));
    const crops = xml.match(/<Frame [^>]*XCrop=[^>]*>/g);
    assert.equal(crops.length, 8);
    const cells = packed.variants.slice(row * 8, row * 8 + 8);
    assert.ok(cells[0].measuredBounds.left < cells[7].measuredBounds.left);
    for (const [col, frame] of crops.entries()) {
      assert.ok(frame.includes(`XCrop="${col * 32}" YCrop="${row * 32}"`));
      assert.ok(frame.includes('Delay="2"'));
      const { left, top, width, height } = cells[col].measuredBounds;
      assert.ok(width <= fitWidth && height <= fitHeight);
      assert.equal(data[((32 * row + top) * 256 + 32 * col + left) * 4], col + 1);
    }
  }

  await assert.rejects(packAnimatedTearAtlas(frames.slice(1)), { code: "INVALID_TEAR_FRAMES" });
  const smaller = await sharp(frames[0]).resize(12).png().toBuffer();
  await assert.rejects(packAnimatedTearAtlas(frames.with(1, smaller)), { code: "INVALID_TEAR_FRAMES" });
});

test("generated icon (32x32) + packed regular-tear atlas (256x416) + tear.anm2 pass validateItemPackage", async (t) => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "tboi-art-pkg-"));
  t.after(() => rm(tmpDir, { recursive: true, force: true }));

  const art = await generateWorkbenchArt({
    name: "Glacier Shard",
    prompt: "Crystalline tear shots that chill enemies on hit.",
    itemType: "passive",
    quality: 3,
    hasCustomTears: true,
    backend: "placeholder",
    seed: "glacier-v1",
  });

  assert.equal(art.backendRequested, "placeholder");
  assert.equal(art.backendUsed, "placeholder");
  assert.equal(art.icon.width, 32);
  assert.equal(art.icon.height, 32);
  assert.ok(art.tear);
  assert.equal(art.tear.width, 256);
  assert.equal(art.tear.height, 416);

  const spec = {
    schemaVersion: 1,
    itemId: "glacier_shard",
    name: "Glacier Shard",
    description: "Crystalline tears",
    quality: 3,
    itemType: "passive",
    tags: ["tears", "ice"],
    hasCustomTears: true,
    callbacksNeeded: ["MC_POST_FIRE_TEAR"],
    requiredApis: ["EntityTear:GetSprite"],
    gameplaySummary: "Replaces tears with deterministic glacier tear sprites.",
    testScenario: {
      setup: "Start a Save File 2 run as Isaac.",
      action: "Give Glacier Shard and fire tears across the room.",
      expected: "RegularTear1–13 variants render cleanly with the custom glacier atlas.",
    },
    tearAssets: {
      atlas: "tear.png",
      anm2: "tear.anm2",
    },
  };

  await writeItemPackage(tmpDir, {
    spec,
    xml: '<passive id="glacier_shard" name="Glacier Shard" description="Crystalline tears" quality="3" gfx="custom/glacier_shard.png" />\n',
    lua: 'return { id = "glacier_shard", register = function() end }\n',
    iconBuffer: art.icon.buffer,
    extraFiles: {
      "tear.png": art.tear.atlasBuffer,
      "tear.anm2": art.tear.anm2Xml,
    },
  });

  const report = await validateItemPackage(tmpDir);
  assert.equal(report.valid, true, report.truncatedSummary);
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.warnings, []);
});

test("placeholder backend works completely offline with deterministic hashes", async () => {
  const input = {
    name: "Wall Breaker",
    prompt: "Cracks an interior room wall.",
    itemType: "active",
    quality: 4,
    hasCustomTears: true,
    backend: "placeholder",
    seed: "rev-0001",
  };

  const progress = [];
  const onProgress = message => progress.push(message);
  const first = await generateWorkbenchArt({ ...input, onProgress });
  assert.deepEqual(progress, ["Generating item icon", "Generating tear sprite"]);
  const second = await generateWorkbenchArt(input);

  assert.equal(first.backendUsed, "placeholder");
  assert.equal(first.icon.sha256, second.icon.sha256);
  assert.equal(first.icon.dataUrl, second.icon.dataUrl);
  assert.equal(first.tear.pixelsSha256, second.tear.pixelsSha256);
  assert.equal(first.tear.atlasSha256, second.tear.atlasSha256);
  assert.equal(first.tear.anm2Sha256, second.tear.anm2Sha256);

  progress.length = 0;
  const noTears = await generateWorkbenchArt({ ...input, hasCustomTears: false, onProgress });
  assert.deepEqual(progress, ["Generating item icon"]);
  assert.equal(noTears.tear, null);
  assert.equal(noTears.icon.sha256, first.icon.sha256);

  const otherIcon = await generatePlaceholderIconBuffer({
    name: "Different Relic",
    prompt: "Passive charm",
    itemType: "passive",
    quality: 1,
  });
  assert.notEqual(Buffer.compare(otherIcon, first.icon.buffer), 0);
});

test("nebius backend works via injected fetch without ComfyUI and errors cleanly without leaking secrets", async () => {
  const iconFixture = await makeFixtureTearWithSolidBackground({
    size: 128,
    bg: { r: 255, g: 255, b: 255 },
    body: { r: 225, g: 120, b: 45 },
  });
  const tearFixture = await makeFixtureTearWithSolidBackground({
    size: 128,
    bg: { r: 255, g: 255, b: 255 },
    body: { r: 90, g: 210, b: 195 },
  });

  const calls = [];
  const fakeToken = "fake-test-token-do-not-leak-98765";
  const mockFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, authHeader: init.headers.Authorization, body });
    const buf = calls.length === 1 ? iconFixture : tearFixture;
    return {
      ok: true,
      status: 200,
      async json() {
        return { data: [{ b64_json: buf.toString("base64") }] };
      },
    };
  };

  const result = await generateWorkbenchArt({
    name: "Solar Tear",
    prompt: "Radiant fiery tear orb",
    itemType: "passive",
    quality: 4,
    hasCustomTears: true,
    backend: "nebius",
    env: {
      NEBIUS_API_KEY: fakeToken,
      NEBIUS_IMAGE_MODEL: "test-image-model",
      NEBIUS_BASE_URL: "https://example.invalid/v1/",
    },
    fetchImpl: mockFetch,
  });

  assert.equal(result.backendRequested, "nebius");
  assert.equal(result.backendUsed, "nebius");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, "https://example.invalid/v1/images/generations");
  assert.match(calls[1].body.prompt, /no spritesheet, no multiple frames/i);
  assert.equal(result.icon.width, 32);
  assert.equal(result.icon.height, 32);
  assert.equal(result.tear.width, 256);
  assert.equal(result.tear.height, 416);

  // Returned result must never contain the token.
  const serializedResult = JSON.stringify({
    backendRequested: result.backendRequested,
    backendUsed: result.backendUsed,
    iconSha: result.icon.sha256,
    tearHashes: {
      pixels: result.tear.pixelsSha256,
      atlas: result.tear.atlasSha256,
      anm2: result.tear.anm2Sha256,
    },
  });
  assert.ok(!serializedResult.includes(fakeToken));

  // Missing key produces clean non-secret error.
  await assert.rejects(
    generateWorkbenchArt({
      name: "Solar Tear",
      prompt: "Radiant tear",
      backend: "nebius",
      env: {},
    }),
    (err) => {
      assert.equal(err.code, "NEBIUS_API_KEY_MISSING");
      assert.match(err.message, /local \.env file/i);
      assert.ok(!err.message.includes(fakeToken));
      return true;
    },
  );

  // Upstream HTTP error echoing a Bearer token must be redacted.
  await assert.rejects(
    generateWorkbenchArt({
      name: "Solar Tear",
      prompt: "Radiant tear",
      backend: "nebius",
      env: {
        NEBIUS_API_KEY: fakeToken,
        NEBIUS_IMAGE_MODEL: "test-image-model",
      },
      fetchImpl: async () => ({
        ok: false,
        status: 401,
        async text() {
          return `Unauthorized for Bearer ${fakeToken}`;
        },
      }),
    }),
    (err) => {
      assert.equal(err.code, "NEBIUS_HTTP_ERROR");
      assert.ok(!err.message.includes(fakeToken), "secret token must be redacted");
      assert.match(err.message, /\[REDACTED\]/);
      return true;
    },
  );
});

test("comfyui backend works via injected client and supports clean error or optional placeholder fallback", async () => {
  const fixture = await makeFixtureTearWithSolidBackground({ size: 128 });
  const prompts = [];

  const result = await generateWorkbenchArt({
    name: "Cinder Gem",
    prompt: "Glowing ember stone",
    itemType: "passive",
    quality: 2,
    hasCustomTears: true,
    backend: "comfyui",
    comfyUrl: "http://127.0.0.1:8188",
    comfyCheckpoint: "pixel_test.safetensors",
    comfyuiClient: {
      async assertReady(url) {
        assert.equal(url, "http://127.0.0.1:8188");
      },
      async generateImage({ prompt, negative }) {
        prompts.push({ prompt, negative });
        return fixture;
      },
    },
  });

  assert.equal(result.backendRequested, "comfyui");
  assert.equal(result.backendUsed, "comfyui");
  assert.equal(prompts.length, 2);
  assert.match(prompts[1].negative, /spritesheet/i);
  assert.equal(result.icon.width, 32);
  assert.equal(result.tear.width, 256);
  assert.equal(result.tear.height, 416);

  // Absent ComfyUI reports clean error by default.
  const failingClient = {
    async assertReady() {
      throw new Error("ComfyUI is not running at http://127.0.0.1:8188 (ECONNREFUSED).");
    },
    async generateImage() {
      throw new Error("should not be called");
    },
  };

  await assert.rejects(
    generateWorkbenchArt({
      name: "Cinder Gem",
      prompt: "Glowing ember stone",
      backend: "comfyui",
      comfyUrl: "http://127.0.0.1:8188",
      comfyCheckpoint: "pixel_test.safetensors",
      comfyuiClient: failingClient,
    }),
    (err) => {
      assert.equal(err.code, "COMFYUI_UNAVAILABLE");
      assert.match(err.message, /ComfyUI is not running/i);
      return true;
    },
  );

  // With fallbackToPlaceholder: true, cleanly falls back to deterministic offline placeholder.
  const fallback = await generateWorkbenchArt({
    name: "Cinder Gem",
    prompt: "Glowing ember stone",
    hasCustomTears: true,
    backend: "comfyui",
    comfyUrl: "http://127.0.0.1:8188",
    comfyCheckpoint: "pixel_test.safetensors",
    comfyuiClient: failingClient,
    fallbackToPlaceholder: true,
  });

  assert.equal(fallback.backendRequested, "comfyui");
  assert.equal(fallback.backendUsed, "placeholder");
  assert.match(fallback.fallbackReason, /ComfyUI is not running/i);
  assert.equal(fallback.icon.width, 32);
  assert.equal(fallback.tear.width, 256);
  assert.equal(fallback.tear.height, 416);
});
