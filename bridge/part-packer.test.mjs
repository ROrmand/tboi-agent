import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";
import { readAssetPreviews } from "./asset-preview.mjs";
import { installChatItem, uninstallChatItem } from "./item-install.mjs";
import { createItemLibrary } from "./item-library.mjs";
import { assertValidItemSpec, readItemPackage, writeItemPackage } from "./item-package.mjs";
import { validateItemPackage, validateItemSpec, validatePackageImages } from "./item-validate.mjs";
import { packPart } from "./part-packer.mjs";
import { syncCustomPackages } from "./sync-mod.mjs";

const sample = path.resolve(import.meta.dirname, "../content-contract/samples/ember-charm");
const itemId = "ember_charm";
const closed = () => ({ state: "closed", isaacRunning: false });
const idle = { id: "idle", loop: true, frames: [{ ref: 0, delay: 1 }] };
const spin = { id: "spin", loop: false, frames: [{ ref: 4, delay: 2 }, { ref: 1, delay: 3 }, { ref: 4, delay: 1 }] };
const wheel = { id: "wheel", size: [64, 48], pivot: [26, 20], clips: [idle, spin] };
const ball = { id: "ball", size: [16, 16], pivot: [8, 8], clips: [idle] };

function png([width, height], r = 40) {
  return sharp({ create: { width, height, channels: 4, background: { r, g: 80, b: 50, alpha: 1 } } }).png().toBuffer();
}

async function fixture(t) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "item-parts-"));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const packageDir = path.join(rootDir, "pkg");
  const targetModDir = path.join(rootDir, "mod");
  const pkg = await readItemPackage(sample);
  const red = await png(wheel.size, 220);
  const green = await png(wheel.size, 10);
  const first = await packPart({ part: wheel, itemId, frames: { idle: [red], spin: [green, red, green] } });
  const second = await packPart({ part: ball, itemId, frames: { idle: [await png(ball.size)] } });
  const data = {
    spec: { ...pkg.spec, parts: [first.declaration, second.declaration] },
    xml: pkg.xml, lua: pkg.lua, iconBuffer: await readFile(pkg.iconPath),
    extraFiles: { ...first.extraFiles, ...second.extraFiles },
  };
  await writeItemPackage(packageDir, data);
  const replace = async (parts) => writeItemPackage(packageDir, {
    ...data, spec: { ...pkg.spec, parts: parts.map(part => part.declaration) },
    extraFiles: Object.assign({}, ...parts.map(part => part.extraFiles)),
  });
  return { rootDir, packageDir, targetModDir, itemId, data, replace, first, second };
}

test("parts retain exact pixels, pivots, timing and one atlas cell per frame entry across rows", async () => {
  const size = [128, 12];
  const raw = { width: 128, height: 12, channels: 4 };
  const pixels = Buffer.alloc(128 * 12 * 4, 0);
  pixels.writeUInt32BE(0xff33aa77, 4);
  pixels.writeUInt32BE(0x123456ff, pixels.length - 4);
  const frame = await sharp(pixels, { raw }).png().toBuffer();
  const part = { id: "ribbon", size, pivot: [4, 12], clips: [{ ...idle, frames: Array(9).fill(idle.frames[0]) }] };
  const input = { itemId, part, frames: { idle: Array(9).fill(frame) } };
  const result = await packPart(input);
  assert.deepEqual(await packPart(input), result);
  const { declaration, extraFiles } = result;
  assert.deepEqual(declaration, { id: "ribbon", atlas: "parts/ribbon.png", anm2: "parts/ribbon.anm2", clips: ["idle"] });
  assert.match(extraFiles[declaration.anm2], /XPivot="4" YPivot="12" XCrop="0" YCrop="12" Width="128" Height="12"/);
  assert.match(extraFiles[declaration.anm2], /FrameNum="9" Loop="true"/);
  const image = sharp(extraFiles[declaration.atlas]);
  const { width, height } = await image.metadata();
  assert.deepEqual([width, height], [1024, 24]);
  assert.deepEqual(await image.extract({ left: 0, top: 12, width: 128, height: 12 }).raw().toBuffer(), pixels);
});

test("part packer rejects invalid frame data and atlas overflow before encoding", async () => {
  const image = await png(ball.size);
  const frames = { idle: [image] };
  for (const part of [
    { ...ball, id: "../bad" }, { ...ball, pivot: [8, 17] }, { ...ball, size: [7, 8] },
    { ...ball, clips: [{ ...idle, frames: [{ ref: 0, delay: 0 }] }] },
    { ...ball, clips: [{ ...idle, frames: [{ ref: 32, delay: 1 }] }] },
  ]) await assert.rejects(packPart({ part, itemId, frames }));
  await assert.rejects(packPart({ part: ball, itemId, frames: { idle: [] } }), /frame count/);
  await assert.rejects(packPart({ part: ball, itemId, frames: { idle: [await png([16, 8])] } }), /16x16 PNG/);
  const clips = ["one", "two", "three"].map(id => ({ ...idle, id, frames: Array(32).fill(idle.frames[0]) }));
  await assert.rejects(packPart({
    part: { ...ball, size: [128, 128], clips }, itemId,
    frames: Object.fromEntries(clips.map(({ id }) => [id, Array(32).fill(image)])),
  }), /atlas limit/);
});

test("part declarations reject unsafe names, conflicting assets, wrong paths and excess counts", async t => {
  const { data, packageDir } = await fixture(t);
  const part = (id, clips = ["idle"]) => ({ id, atlas: `parts/${id}.png`, anm2: `parts/${id}.anm2`, clips });
  for (const change of [
    { effectAssets: [] }, { tearAssets: { atlas: "Parts/WHEEL.png" } }, { parts: null },
    { parts: Array.from({ length: 9 }, (_, i) => part("a" + i)) },
    { parts: [part("a"), part("a")] }, { parts: [{ ...part("a"), atlas: "parts/b.png" }] },
    { parts: [{ ...part("a"), anm2: "../a.anm2" }] }, { parts: [{ ...part("a"), extra: true }] },
    ...["icon", "constructor", "prototype", "com1", "aux", "nosave", "x-y", "a".repeat(33)].map(id => ({ parts: [part(id)] })),
    ...[[], ["a", "a"], ["N"], ["con"], ["a", "b", "c", "d", "e", "f", "g"]].map(clips => ({ parts: [part("x", clips)] })),
  ]) {
    const spec = { ...data.spec, ...change };
    assert.throws(() => assertValidItemSpec(spec), { code: "INVALID_SPEC" });
    assert.equal(validateItemSpec(spec).valid, false);
  }
  await assert.rejects(writeItemPackage(packageDir, { ...data, extraFiles: { "parts/stray.png": "stray" } }), /Undeclared/);
});

test("multi-part packages validate and the library stores a correctly timed preview per clip", async t => {
  const { rootDir, packageDir } = await fixture(t);
  const report = await validateItemPackage(packageDir);
  assert.ok(report.valid, report.truncatedSummary);
  const pkg = await readItemPackage(packageDir);
  assert.ok(pkg.manifestMatches);
  assert.deepEqual(pkg.tearAssets, []);
  assert.deepEqual(pkg.effectAssets.map(asset => asset.path), ["parts/ball.anm2", "parts/ball.png", "parts/wheel.anm2", "parts/wheel.png"]);
  const library = createItemLibrary({ rootDir });
  await library.put({ itemId, packageDir, messages: [] });
  const { effectPreviews } = await library.get(itemId);
  assert.deepEqual(effectPreviews.map(p => p.id), ["wheel_idle", "wheel_spin", "ball_idle"]);
  const preview = sharp(Buffer.from(effectPreviews[1].dataUrl.split(",")[1], "base64"), { animated: true });
  const { width, pageHeight, delay, loop } = await preview.metadata();
  assert.deepEqual([width, pageHeight, delay, loop], [64, 48, [67, 100, 33], 1]);
  const pixels = await preview.ensureAlpha().raw().toBuffer();
  assert.deepEqual([0, 1, 2].map(i => pixels[i * 64 * 48 * 4]), [10, 220, 10]);
});

test("manifest, image and preview checks catch corrupt or mismatched part files", async t => {
  const { packageDir, data } = await fixture(t);
  const xml = data.extraFiles["parts/wheel.anm2"];
  const file = path.join(packageDir, "parts/wheel.anm2");
  for (const changed of [
    xml.replace("wheel.png", "../wheel.png"), xml.replace('Name="spin"', 'Name="other"'),
    xml.replace('Loop="true"', 'Loop="yes"'), xml.replace('FrameNum="1"', 'FrameNum="2"'),
    xml.replace('XCrop="64"', 'XCrop="0"'), xml.replace('YCrop="0"', 'YCrop="48"'),
    xml.replace('Delay="3"', 'Delay="0"'), xml.replace('Width="64"', 'Width="4"'),
  ]) {
    await writeFile(file, changed);
    assert.equal((await validatePackageImages(packageDir, data.spec)).valid, false);
    await assert.rejects(readAssetPreviews(packageDir, data.spec));
  }
  await writeFile(file, xml);
  await writeFile(path.join(packageDir, "parts/ball.png"), await png([1025, 16]));
  const report = await validateItemPackage(packageDir);
  assert.ok(report.errors.some(issue => issue.code === "MANIFEST_HASH_MISMATCH"));
  assert.ok(report.errors.some(issue => issue.code === "PART_ASSET_INVALID"));
  await rm(file);
  await assert.rejects(readItemPackage(packageDir), { code: "MISSING_FILE" });
});

test("reinstall removes stale parts and uninstall removes only this item's declared files", async t => {
  const args = await fixture(t);
  const { packageDir, targetModDir, replace, first } = args;
  const dir = path.join(targetModDir, "resources/gfx/effects/custom/ember_charm/parts");
  await mkdir(path.join(targetModDir, "content"), { recursive: true });
  await writeFile(path.join(targetModDir, "main.lua"), 'local mod = RegisterMod("test", 1)\n');
  await writeFile(path.join(targetModDir, "content/items.xml"), "<items>\n</items>\n");
  const install = async () => {
    const result = await installChatItem(args, closed);
    assert.ok(result.installed, result.message);
  };
  await install();
  for (const [name, bytes] of Object.entries(args.data.extraFiles)) {
    assert.deepEqual(await readFile(path.join(dir, path.basename(name))), Buffer.from(bytes));
  }
  await writeFile(path.join(dir, "keep.png"), "keep");
  const other = path.join(dir, "../../other/parts");
  await mkdir(other, { recursive: true });
  await writeFile(path.join(other, "ball.png"), "other");
  await replace([first]);
  await syncCustomPackages([packageDir], targetModDir, { luaOnly: true });
  await readFile(path.join(dir, "ball.png"));
  await install();
  for (const ext of ["png", "anm2"]) await assert.rejects(readFile(path.join(dir, "ball." + ext)), { code: "ENOENT" });
  await readFile(path.join(dir, "wheel.png"));
  const removed = await uninstallChatItem(args, closed);
  assert.ok(removed.removed, removed.message);
  for (const ext of ["png", "anm2"]) await assert.rejects(readFile(path.join(dir, "wheel." + ext)), { code: "ENOENT" });
  assert.equal(await readFile(path.join(dir, "keep.png"), "utf8"), "keep");
  assert.equal(await readFile(path.join(other, "ball.png"), "utf8"), "other");
});

test("sync preserves locally replaced parts and refuses stale paths through junctions", async t => {
  const { packageDir, targetModDir, replace, first, rootDir } = await fixture(t);
  const dir = path.join(targetModDir, "resources/gfx/effects/custom/ember_charm/parts");
  const sync = () => syncCustomPackages([packageDir], targetModDir);
  await sync();
  await writeFile(path.join(dir, "ball.png"), "local");
  await replace([first]);
  await sync();
  assert.equal(await readFile(path.join(dir, "ball.png"), "utf8"), "local");
  await replace([]);
  const external = path.join(rootDir, "external");
  await mkdir(external);
  await writeFile(path.join(external, "wheel.png"), first.extraFiles["parts/wheel.png"]);
  await rm(dir, { recursive: true });
  await symlink(external, dir, "junction");
  await assert.rejects(sync(), /linked/);
  assert.deepEqual(await readFile(path.join(external, "wheel.png")), first.extraFiles["parts/wheel.png"]);
});
