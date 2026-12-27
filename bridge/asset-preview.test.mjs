import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import { renderAssetPreview, assetPreviewDataUrl } from "./asset-preview.mjs";
import { chat } from "./item-conversations.mjs";

async function atlas(columns, rows = 1) {
  const raw = { width: columns * 32, height: rows * 32, channels: 4 };
  const pixels = Buffer.alloc(raw.width * raw.height * 4, 255);
  for (let y = 0; y < raw.height; y++) {
    for (let x = 0; x < raw.width; x++) {
      pixels[(y * raw.width + x) * 4] = Math.floor(y / 32) * columns + Math.floor(x / 32);
    }
  }
  return sharp(pixels, { raw }).png().toBuffer();
}

function clip(name, count, row = 0, start = 0) {
  const frames = Array.from({ length: count }, (_, i) =>
    `<Frame XCrop="${(i + start) * 32}" YCrop="${row * 32}" Width="32" Height="32" Delay="${name === "Play" ? 1 : 2}"/>`);
  return `<Animation Name="${name}" Loop="${name !== "Play"}"><RootAnimation><Frame Delay="12"/></RootAnimation>
    <LayerAnimations><LayerAnimation LayerId="0">${frames.join("")}</LayerAnimation></LayerAnimations></Animation>`;
}

function actor(name, clips) {
  return `<AnimatedActor><Info Fps="30"/><Animations DefaultAnimation="${name}">${clips}</Animations></AnimatedActor>`;
}

test("animated previews follow ANM2 crops, timing and loop settings", async () => {
  const placed = actor("Idle", clip("Idle", 12) + clip("Arm", 12, 0, 12));
  const tear = actor("RegularTear6", Array.from({ length: 13 }, (_, i) => clip("RegularTear" + (i + 1), 8, i)).join(""));
  for (const [png, xml, name, first, count, duration, loop] of [
    [await atlas(8, 13), tear, undefined, 40, 8, 533, 0],
    [await atlas(8, 13), tear, "RegularTear13", 96, 8, 533, 0],
    [await atlas(8), actor("Idle", clip("Idle", 8)), undefined, 0, 8, 533, 0],
    [await atlas(24), placed, undefined, 0, 12, 800, 0],
    [await atlas(24), placed, "Arm", 12, 12, 800, 0],
    [await atlas(12), actor("Play", clip("Play", 12)), undefined, 0, 12, 400, 1],
  ]) {
    const preview = sharp(await renderAssetPreview(png, xml, name), { animated: true });
    const meta = await preview.metadata();
    assert.deepEqual([meta.format, meta.width, meta.pageHeight, meta.pages, meta.loop], ["webp", 32, 32, count, loop]);
    assert.equal(meta.delay.reduce((a, b) => a + b), duration);
    const pixels = await preview.ensureAlpha().raw().toBuffer();
    for (let i = 0; i < count; i++) assert.equal(pixels[i * 4096], first + i);
  }
});

test("v1 previews retain PNG bytes and malformed v2 crops are rejected", async () => {
  for (const png of [await atlas(8, 2), await atlas(1), await atlas(2), await atlas(4)]) {
    assert.equal(await renderAssetPreview(png, ""), png);
  }
  await assert.rejects(renderAssetPreview(await atlas(8), actor("Idle", clip("Idle", 8, 1))), /frame/);
});

test("chat persists generated WebP previews and rejects disguised images", async () => {
  const dataUrl = await assetPreviewDataUrl(await atlas(8), actor("Idle", clip("Idle", 8)));
  const messages = [{ role: "assistant", content: "Preview", previews: [{ id: "projectile", dataUrl }] }];
  assert.deepEqual(chat(messages), messages);
  messages[0].previews[0].dataUrl = "data:image/webp;base64,UklGRgAAAAAxMjM0";
  assert.throws(() => chat(messages), /preview/);
});
