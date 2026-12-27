import { lstat, mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import sharp from "sharp";
import { packAssetFrames } from "../bridge/asset-packer.mjs";
import { loadAssetTemplate } from "../bridge/asset-templates.mjs";
import { renderAssetPreview } from "../bridge/asset-preview.mjs";
import * as art from "../bridge/workbench-art.mjs";

const counts = { tear: 8, projectile: 8, placed_object: 24, effect: 12 };
const usage = `node scripts/build-anm2.mjs --manifest animation.json --out output
node scripts/build-anm2.mjs --frames directory --asset tear|projectile|placed_object|effect --out output`;

async function readBounded(file, limit) {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.size > limit) {
    throw new Error(`Expected a regular file of at most ${limit} bytes: ${file}`);
  }
  return readFile(file);
}

async function numberedFiles(directory) {
  const numbers = new Map();
  for (const file of await readdir(directory)) {
    if (!/\.png$/i.test(file)) continue;
    const match = file.match(/(\d+)_?\.png$/i);
    if (!match) throw new Error(`Missing frame number: ${file}`);
    const number = Number(match[1]);
    if (!Number.isSafeInteger(number) || numbers.has(number)) {
      throw new Error(`Invalid or duplicate frame number: ${file}`);
    }
    numbers.set(number, file);
  }
  const ordered = [...numbers.keys()].sort((a, b) => a - b);
  if (ordered.some((number, index) => number !== ordered[0] + index)) {
    throw new Error("Frame numbers must be consecutive.");
  }
  return ordered.map(number => numbers.get(number));
}

async function readSequence({ manifest, frames, asset }) {
  if (manifest && frames === undefined && asset === undefined) {
    if (!/\.json$/i.test(manifest)) throw new Error("Expected a .json manifest.");
    const bytes = await readBounded(manifest, 64 * 1024);
    let spec;
    try {
      spec = JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, ""));
    } catch {
      throw new Error("Invalid animation manifest JSON.");
    }
    if (!Array.isArray(spec?.frames) || Object.keys(spec).some(key => !["asset", "frames"].includes(key))) {
      throw new Error("Manifest must contain only asset and a frames array.");
    }
    return { directory: path.dirname(manifest), asset: spec.asset, files: spec.frames };
  }
  if (manifest === undefined && frames && asset) {
    return { directory: frames, asset, files: await numberedFiles(frames) };
  }
  throw new Error(usage);
}

// Sharp can expose only the first frame of an APNG. Check the chunks before decoding.
function isStillPng(bytes) {
  if (bytes.toString("hex", 0, 8) !== "89504e470d0a1a0a") return false;
  for (let pos = 8; pos + 12 <= bytes.length; pos += bytes.readUInt32BE(pos) + 12) {
    const type = bytes.toString("ascii", pos + 4, pos + 8);
    if (type === "acTL") return false;
    if (type === "IDAT") return true;
  }
  return false;
}

async function readFrames({ directory, asset, files }, keyBackground) {
  if (typeof asset !== "string" || !Object.hasOwn(counts, asset)) {
    throw new Error("Expected asset tear, projectile, placed_object or effect.");
  }
  if (files.length !== counts[asset]) throw new Error(`Expected ${counts[asset]} frames for ${asset}.`);
  const frames = [];
  let size;
  for (const file of files) {
    if (typeof file !== "string" || !/^[^\\/:\x00-\x1f]+\.png$/i.test(file)) {
      throw new Error("Frames must be local PNG filenames without paths.");
    }
    const bytes = await readBounded(path.join(directory, file), 16 * 1024 * 1024);
    if (!isStillPng(bytes)) throw new Error(`Expected a single transparent PNG frame: ${file}`);
    const image = sharp(bytes, { limitInputPixels: 4096 ** 2 });
    const { format, width, height, hasAlpha, pages } = await image.metadata();
    if (format !== "png" || (!hasAlpha && !keyBackground) || pages > 1) {
      throw new Error(`Expected a transparent PNG frame: ${file}`);
    }
    size ??= [width, height];
    if (size[0] !== width || size[1] !== height) throw new Error(`Frame dimensions differ: ${file}`);
    const frame = keyBackground ? await art.removeKeyableBackground(bytes) : bytes;
    const alpha = await sharp(frame).extractChannel("alpha").raw().toBuffer();
    if (!alpha.includes(0) || !alpha.some(value => value > 0)) {
      throw new Error(`Frame must have transparent and visible pixels: ${file}`);
    }
    frames.push(frame);
  }
  return frames;
}

async function pack(asset, frames) {
  if (asset === "tear") return art.packAnimatedTearAtlas(frames, { spritesheetPath: "tear.png" });
  const template = await loadAssetTemplate(asset, 2);
  return packAssetFrames({ template, frames, id: asset });
}

export async function buildAnm2(args, packFrames = pack) {
  const { values, tokens } = parseArgs({ args, tokens: true, options: {
    manifest: { type: "string" }, frames: { type: "string" },
    asset: { type: "string" }, out: { type: "string" },
    preview: { type: "boolean" }, "key-background": { type: "boolean" },
  } });
  if (!values.out?.trim() || tokens.length !== Object.keys(values).length) throw new Error(usage);
  const sequence = await readSequence(values);
  const { asset } = sequence;
  const { atlasBuffer, anm2Xml } = await packFrames(asset, await readFrames(sequence, values["key-background"]));
  const preview = values.preview && await renderAssetPreview(atlasBuffer, anm2Xml);
  await mkdir(values.out, { recursive: true });
  const atlas = path.join(values.out, `${asset}.png`);
  const anm2 = path.join(values.out, `${asset}.anm2`);
  const outputs = { atlas, anm2 };
  const written = [];
  async function save(file, data) {
    await writeFile(file, data, { flag: "wx" });
    written.push(file);
  }
  try {
    await save(atlas, atlasBuffer);
    await save(anm2, anm2Xml);
    if (preview) {
      outputs.preview = path.join(values.out, `${asset}.webp`);
      await save(outputs.preview, preview);
    }
  } catch (error) {
    await Promise.all(written.map(file => unlink(file)));
    throw error;
  }
  return outputs;
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  buildAnm2(process.argv.slice(2)).then(result => console.log(JSON.stringify(result))).catch(error => {
    console.error(`build-anm2: ${error.message}`);
    process.exitCode = 1;
  });
}
