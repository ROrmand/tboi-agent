import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import sharp from "sharp";
import { packAssetFrames } from "./asset-packer.mjs";

const template = {
  templateId: "effect_burst_v1", assetClass: "effect",
  columns: 4, rows: 1, cellWidth: 32, cellHeight: 32,
  pivotX: 16, pivotY: 16, fitWidth: 30, fitHeight: 30, fps: 30,
  defaultAnimation: "Play",
  animations: [{
    name: "Play", loop: false,
    frames: [1, 2, 3, 4].map((delay, index) => ({ index, delay })),
  }],
};

const colors = [0xff0000ff, 0x00ff00ff, 0x0000ffff, 0x202020ff];

function still(color) {
  const pixels = Buffer.alloc(32 * 32 * 4, 255);
  if (color) {
    for (let y = 3; y < 13; y++) {
      for (let x = 2; x < 22; x++) pixels.writeUInt32BE(color, (32 * y + x) * 4);
    }
  }
  return sharp(pixels, { raw: { width: 32, height: 32, channels: 4 } }).png().toBuffer();
}

test("effect packs keyed, centered frames with deterministic pixels, PNG and ANM2", async () => {
  const input = { template, id: "effect", frames: await Promise.all(colors.map(still)) };
  const result = await packAssetFrames(input);
  assert.deepEqual(await packAssetFrames(input), result);
  const { atlasBuffer, anm2Xml, hashes } = result;
  const { data, info } = await sharp(atlasBuffer).raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height, info.channels], [128, 32, 4]);
  for (let y = 0; y < 32; y++) {
    for (let x = 0; x < 128; x++) {
      const inside = x % 32 >= 1 && x % 32 < 31 && y >= 8 && y < 23;
      assert.equal(data.readUInt32BE((128 * y + x) * 4), inside ? colors[Math.floor(x / 32)] : 0);
    }
  }
  for (const [key, bytes] of Object.entries({ pixels: data, atlas: atlasBuffer, anm2: anm2Xml })) {
    assert.equal(hashes[key], createHash("sha256").update(bytes).digest("hex"));
  }
  assert.match(anm2Xml, /Fps="30"/);
  assert.match(anm2Xml, /<Spritesheet Path="effect\.png" Id="0"/);
  assert.match(anm2Xml, /DefaultAnimation="Play"/);
  assert.match(anm2Xml, /<Animation Name="Play" FrameNum="10" Loop="false">/);
  assert.match(anm2Xml, /<RootAnimation>\s*<Frame [^>]*Delay="10"/);
  const crops = [...anm2Xml.matchAll(/XPivot="16" YPivot="16" XCrop="(\d+)" YCrop="0" Width="32" Height="32" [^>]*Delay="(\d+)"/g)];
  assert.deepEqual(crops.map(([, x, delay]) => [+x, +delay]), [[0, 1], [32, 2], [64, 3], [96, 4]]);
});

test("placed object keeps independent Idle and Arm timelines", async () => {
  const object = {
    ...template, assetClass: "placed_object", templateId: "placed_object_v1",
    columns: 2, defaultAnimation: "Idle",
    animations: [
      { name: "Idle", loop: true, frames: [{ index: 0, delay: 4 }] },
      { name: "Arm", loop: false, frames: [{ index: 1, delay: 2 }] },
    ],
  };
  const frames = await Promise.all(colors.slice(0, 2).map(still));
  const { anm2Xml } = await packAssetFrames({ template: object, id: "placed_object", frames });
  assert.match(anm2Xml, /DefaultAnimation="Idle"/);
  assert.match(anm2Xml, /Name="Idle" FrameNum="4" Loop="true"[\s\S]*?XCrop="0"/);
  assert.match(anm2Xml, /Name="Arm" FrameNum="2" Loop="false"[\s\S]*?XCrop="32"/);
});

test("projectile packs single-frame Idle atlas at 32x32", async () => {
  const projectile = {
    ...template,
    templateId: "projectile_v1",
    assetClass: "projectile",
    columns: 1,
    defaultAnimation: "Idle",
    animations: [{ name: "Idle", loop: true, frames: [{ index: 0, delay: 1 }] }],
  };
  const { atlasBuffer, anm2Xml, hashes } = await packAssetFrames({
    template: projectile,
    id: "projectile",
    frames: [await still(colors[0])],
  });
  const { info } = await sharp(atlasBuffer).raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height, info.channels], [32, 32, 4]);
  assert.match(anm2Xml, /<Spritesheet Path="projectile\.png" Id="0"/);
  assert.match(anm2Xml, /DefaultAnimation="Idle"/);
  assert.match(anm2Xml, /Name="Idle" FrameNum="1" Loop="true"[\s\S]*?XCrop="0" YCrop="0"/);
  assert.ok(hashes.pixels && hashes.atlas && hashes.anm2);
});

test("rejects missing template, missing frames, empty keyed frames, unsafe ids and invalid crops", async () => {
  const input = { template, id: "effect", frames: await Promise.all(colors.map(still)) };
  await assert.rejects(packAssetFrames({ ...input, template: null }), /Template is required/);
  await assert.rejects(packAssetFrames({ ...input, frames: [] }), /Expected 4 frames/);
  await assert.rejects(packAssetFrames({ ...input, id: "../effect" }), /id/);
  const invalid = structuredClone(template);
  invalid.animations[0].frames[2].index = 4;
  await assert.rejects(packAssetFrames({ ...input, template: invalid }), /invalid cell/);
  input.frames[2] = await still();
  await assert.rejects(packAssetFrames(input), /Frame 2 is empty/);
});

test("v2 rejects frames on different canvases", async () => {
  const { loadAssetTemplate } = await import("./asset-templates.mjs");
  const template = await loadAssetTemplate("projectile", 2);
  const frame = await still(colors[0]);
  const frames = Array(template.columns).fill(frame);
  frames[3] = await sharp(frame).resize(31, 32).png().toBuffer();
  await assert.rejects(packAssetFrames({ template, frames, id: "projectile" }), /Frame 3.*dimensions/);
});
