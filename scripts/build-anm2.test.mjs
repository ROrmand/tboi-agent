import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";
import { buildAnm2 } from "./build-anm2.mjs";

async function fixture(t, count = 8) {
  const dir = await mkdtemp(path.join(tmpdir(), "anm2-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const names = [];
  const buffers = [];
  for (let i = 0; i < count; i++) {
    const name = `ComfyUI_${i + 7}_.png`;
    const bytes = await sharp(Buffer.from([0, 0, 0, 0, i, 40, 180, 255]),
      { raw: { width: 2, height: 1, channels: 4 } }).png().toBuffer();
    await writeFile(path.join(dir, name), bytes);
    names.push(name);
    buffers.push(bytes);
  }
  const out = path.join(dir, "out");
  const manifest = path.join(dir, "animation.json");
  return { dir, names, buffers, out, manifest,
    numbered: ["--frames", dir, "--asset", "tear", "--out", out],
    listed: ["--manifest", manifest, "--out", out] };
}

test("directory uses numeric ComfyUI order and protects both existing outputs", async t => {
  const { numbered, out, buffers } = await fixture(t);
  const pack = (asset, frames) => {
    assert.equal(asset, "tear");
    assert.deepEqual(frames, buffers);
    return { atlasBuffer: buffers[0], anm2Xml: "<AnimatedActor/>" };
  };
  const result = await buildAnm2(numbered, pack);
  assert.deepEqual(result, { atlas: path.join(out, "tear.png"), anm2: path.join(out, "tear.anm2") });
  assert.deepEqual(await readFile(result.atlas), buffers[0]);
  await assert.rejects(buildAnm2(numbered, pack), { code: "EEXIST" });
  await rm(result.atlas);
  await assert.rejects(buildAnm2(numbered, pack), { code: "EEXIST" });
  await assert.rejects(readFile(result.atlas), { code: "ENOENT" });
  assert.equal(await readFile(result.anm2, "utf8"), "<AnimatedActor/>");
});

test("manifest preserves explicit order across each non-tear layout", async t => {
  const { names, buffers, listed, manifest } = await fixture(t, 24);
  for (const [asset, count] of [["projectile", 8], ["placed_object", 24], ["effect", 12]]) {
    await writeFile(manifest, JSON.stringify({ asset, frames: names.slice(0, count).reverse() }));
    const result = await buildAnm2(listed, (id, frames) => {
      assert.equal(id, asset);
      assert.deepEqual(frames, buffers.slice(0, count).reverse());
      return { atlasBuffer: frames[0], anm2Xml: "<AnimatedActor/>" };
    });
    assert.equal(path.basename(result.anm2), asset + ".anm2");
  }
});

test("rejects ambiguous inputs, path escapes, custom timing and invalid layouts before writing", async t => {
  const { numbered, listed, names, manifest, out } = await fixture(t);
  await assert.rejects(buildAnm2([...numbered, "--manifest", manifest]), /--manifest/);
  await assert.rejects(buildAnm2([...listed, "--out", out]), /--out/);
  for (const [override, error] of [
    [{ asset: "constructor" }, /Expected asset/],
    [{ fps: 60 }, /only asset/],
    [{ frames: names.slice(1) }, /Expected 8/],
    ...["../x.png", "..\\x.png", "C:x.png", "x.jpg"].map(file =>
      [{ frames: [file, ...names.slice(1)] }, /local PNG/]),
  ]) {
    await writeFile(manifest, JSON.stringify({ asset: "tear", frames: names, ...override }));
    await assert.rejects(buildAnm2(listed), error);
  }
  await assert.rejects(readFile(out), { code: "ENOENT" });
});

test("rejects duplicate numbers, gaps, disguised images, empty and mismatched frames", async t => {
  const { numbered, names, buffers, dir } = await fixture(t);
  const duplicate = path.join(dir, "007.png");
  await writeFile(duplicate, buffers[0]);
  await assert.rejects(buildAnm2(numbered), /duplicate/);
  await rm(duplicate);
  const file = path.join(dir, names[1]);
  await rm(file);
  await assert.rejects(buildAnm2(numbered), /consecutive/);
  await writeFile(file, await sharp(buffers[0]).jpeg().toBuffer());
  await assert.rejects(buildAnm2(numbered), /transparent PNG/);
  await writeFile(file, await sharp(Buffer.alloc(8), { raw: { width: 2, height: 1, channels: 4 } }).png().toBuffer());
  await assert.rejects(buildAnm2(numbered), /visible pixels/);
  await writeFile(file, await sharp(buffers[0]).resize(4, 2).png().toBuffer());
  await assert.rejects(buildAnm2(numbered), /dimensions/);
});
