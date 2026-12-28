import assert from "node:assert/strict";
import test from "node:test";
import { crc32 } from "node:zlib";
import sharp from "sharp";
import { importPng } from "./part-import.mjs";

const url = bytes => "data:image/png;base64," + bytes.toString("base64");
const inspect = image => sharp(Buffer.from(image.split(",")[1], "base64"));
const image = (width, height, background = "#f24122") =>
  sharp({ create: { width, height, background, channels: 4 } });
const png = await image(16, 8).withMetadata().png().toBuffer();
const options = { size: [8, 8], images: [url(png)] };

test("imports ordered stills, strips metadata and pads with transparency", async () => {
  const second = await image(4, 4, "#123456").png().toBuffer();
  const [a, b] = await importPng({ ...options, images: [url(png), url(second)] });
  const meta = await inspect(a).metadata();
  assert.equal(meta.exif, undefined);
  assert.equal(meta.icc, undefined);
  assert.deepEqual([meta.format, meta.width, meta.height], ["png", 8, 8]);
  const bytes = await inspect(a).raw().toBuffer();
  assert.equal(bytes[3], 0);
  assert.deepEqual([...bytes.subarray(64, 68)], [242, 65, 34, 255]);
  assert.deepEqual([...(await inspect(b).raw().toBuffer()).subarray(0, 4)], [18, 52, 86, 255]);
});

test("splits a sheet in row order and applies the same crop to each cell before fitting", async () => {
  const data = Buffer.from([0, 1, 0, 2, 0, 3, 0, 4]);
  const bytes = await sharp(data, { raw: { width: 4, height: 2, channels: 1 } }).png().toBuffer();
  const frames = await importPng({ images: [url(bytes)], size: [8, 12], sheet: { columns: 2, rows: 2 },
    crop: { left: 1, top: 0, width: 1, height: 1 }, fit: "fill" });
  assert.equal(frames.length, 4);
  for (const [i, frame] of frames.entries()) {
    const pixels = await inspect(frame).raw().toBuffer();
    assert.equal(pixels.length, 8 * 12 * 4);
    assert.equal(pixels[0], i + 1);
    assert.equal(pixels.at(-4), i + 1);
  }
});

test("background keying preserves an enclosed highlight", async () => {
  const bytes = await image(8, 8, "white").composite([
    { input: await image(4, 4, "black").png().toBuffer(), left: 2, top: 2 },
    { input: await image(1, 1, "white").png().toBuffer(), left: 3, top: 3 },
  ]).png().toBuffer();
  const [frame] = await importPng({ ...options, images: [url(bytes)], removeBackground: true, fit: "cover" });
  const pixels = await inspect(frame).raw().toBuffer();
  assert.equal(pixels[3], 0);
  assert.equal(pixels[(3 * 8 + 3) * 4 + 3], 255);
});

test("rejects mislabeled, corrupt, animated, remote, oversized and malformed input", async () => {
  const animation = Buffer.alloc(20);
  animation.writeUInt32BE(8);
  animation.write("acTL", 4);
  animation.writeUInt32BE(2, 8);
  animation.writeUInt32BE(crc32(animation.subarray(4, 16)), 16);
  const apng = Buffer.concat([png.subarray(0, 33), animation, png.subarray(33)]);
  const corrupt = Buffer.from(png);
  corrupt[30] ^= 1;
  for (const value of [null, "path.png", "https://example.org/a.png", url(await image(8, 8).jpeg().toBuffer()),
    url(corrupt), url(apng), url(png.subarray(0, -1)), url(png) + "!", url(await image(4097, 1).png().toBuffer()),
    url(Buffer.alloc(5 * 1024 ** 2 + 1))]) {
    await assert.rejects(importPng({ ...options, images: [value] }), /still PNG/);
  }
  const big = url(await image(1024, 1024).png().toBuffer());
  await assert.rejects(importPng({ ...options, images: Array(17).fill(big) }), /batch/);
});

test("validates dimensions, options, counts and cell boundaries before processing", async () => {
  for (const change of [{ size: [7, 8] }, { size: [128, 129] }, { size: ["8", 8] }, { size: [8, 8.1] },
    { fit: "bad" }, { removeBackground: 1 }, { images: [] }, { images: Array(33).fill(url(png)) },
    { sheet: { columns: 3, rows: 1 } }, { sheet: { columns: 8, rows: 8 } }, { sheet: null },
    { sheet: { columns: 2, rows: 1 }, images: [url(png), url(png)] },
    { sheet: { columns: 2, rows: 1 }, crop: { left: 1, top: 0, width: 8, height: 8 } },
    { crop: { left: -1, top: 0, width: 8, height: 8 } }, { crop: null }]) {
    await assert.rejects(importPng({ ...options, ...change }));
  }
});
