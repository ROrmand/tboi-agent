import { crc32 } from "node:zlib";
import sharp from "sharp";
import { removeKeyableBackground } from "./workbench-art.mjs";

const prefix = "data:image/png;base64,";
const maxBytes = 5 * 1024 ** 2;
const maxPixels = 4096 ** 2;
const signature = Buffer.from("89504e470d0a1a0a", "hex");

function integer(value, min, max) {
  return Number.isInteger(value) && value >= min && value <= max;
}

function readPng(url) {
  const invalid = new Error("Choose a valid, still PNG up to 5 MiB and 4096 pixels per side.");
  if (typeof url !== "string" || url.length > prefix.length + 4 * Math.ceil(maxBytes / 3) ||
      !url.startsWith(prefix)) throw invalid;
  const encoded = url.slice(prefix.length);
  const data = Buffer.from(encoded, "base64");
  if (data.length > maxBytes || data.toString("base64") !== encoded ||
      !data.subarray(0, 8).equals(signature) || data.length < 33 ||
      data.readUInt32BE(8) !== 13 || data.toString("latin1", 12, 16) !== "IHDR") throw invalid;

  const width = data.readUInt32BE(16);
  const height = data.readUInt32BE(20);
  if (!integer(width, 1, 4096) || !integer(height, 1, 4096)) throw invalid;
  // Some decoders silently accept a truncated PNG or take just the first APNG frame.
  for (let pos = 8; pos + 12 <= data.length;) {
    const end = pos + 8 + data.readUInt32BE(pos);
    const type = data.toString("latin1", pos + 4, pos + 8);
    if (end + 4 > data.length || crc32(data.subarray(pos + 4, end)) !== data.readUInt32BE(end) ||
        type === "acTL" || type === "fcTL" || type === "fdAT") throw invalid;
    if (type === "IEND") {
      if (end !== pos + 8 || end + 4 !== data.length) throw invalid;
      return { data, width, height };
    }
    pos = end + 4;
  }
  throw invalid;
}

// images are PNG data URLs in playback order. Sheet cells run left to right,
// then top to bottom. Crop coordinates are relative to each cell, before fit.
export async function importPng(options) {
  const { images, size, sheet, crop, fit = "contain", removeBackground = false } = options ?? {};
  if (!Array.isArray(images) || !integer(images.length, 1, 32) ||
      !Array.isArray(size) || size.length !== 2 || !integer(size[0], 8, 128) || !integer(size[1], 8, 128) ||
      !["contain", "cover", "fill"].includes(fit) || typeof removeBackground !== "boolean") {
    throw new Error("Choose 1–32 PNGs, a size of 8–128 pixels per side and a valid fit.");
  }
  const { columns, rows } = sheet === undefined ? { columns: 1, rows: 1 } : sheet ?? {};
  if (!integer(columns, 1, 32) || !integer(rows, 1, 32) || columns * rows > 32 ||
      (sheet !== undefined && images.length !== 1)) {
    throw new Error("Choose one sprite sheet with up to 32 cells.");
  }

  let bytes = 0;
  let pixels = 0;
  const inputs = [];
  for (const url of images) {
    const input = readPng(url);
    bytes += input.data.length;
    pixels += input.width * input.height;
    if (bytes > 16 * 1024 ** 2 || pixels > maxPixels) {
      throw new Error("Keep the batch within 16 MiB and 16,777,216 pixels.");
    }
    const cellWidth = input.width / columns;
    const cellHeight = input.height / rows;
    if (!Number.isInteger(cellWidth) || !Number.isInteger(cellHeight)) {
      throw new Error("The grid must divide the sprite sheet into equal cells.");
    }
    const { left, top, width, height } = crop === undefined
      ? { left: 0, top: 0, width: cellWidth, height: cellHeight } : crop ?? {};
    if (!integer(left, 0, cellWidth - 1) || !integer(top, 0, cellHeight - 1) ||
        !integer(width, 1, cellWidth - left) || !integer(height, 1, cellHeight - top)) {
      throw new Error("The crop must fit inside every image or sheet cell.");
    }
    inputs.push({ ...input, cellWidth, cellHeight, left, top, cropWidth: width, cropHeight: height });
  }

  const frames = [];
  for (const input of inputs) {
    const { data, width, height, cellWidth, cellHeight, left, top, cropWidth, cropHeight } = input;
    // Decode once per sheet, and never hand user-supplied bytes to the background helper.
    const raw = await sharp(data, { limitInputPixels: maxPixels, failOn: "warning" })
      .toColourspace("srgb").ensureAlpha().raw().toBuffer();
    for (let index = 0; index < rows * columns; index++) {
      let image = sharp(raw, { raw: { width, height, channels: 4 } }).extract({
        left: left + (index % columns) * cellWidth,
        top: top + Math.floor(index / columns) * cellHeight,
        width: cropWidth, height: cropHeight,
      });
      if (removeBackground) image = sharp(await removeKeyableBackground(await image.png().toBuffer()));
      const png = await image.resize(size[0], size[1], {
        fit, kernel: sharp.kernel.nearest, background: "#00000000",
      }).png().toBuffer();
      frames.push(prefix + png.toString("base64"));
    }
  }
  return frames;
}
