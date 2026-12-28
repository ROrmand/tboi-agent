import sharp from "sharp";
import { buildAnm2 } from "./asset-packer.mjs";
import { assertValidItemId, getDeclaredEffectAssetPaths } from "./item-package.mjs";
import { DETERMINISTIC_PNG_OPTIONS } from "./workbench-art.mjs";

export async function packPart({ part, itemId, frames }) {
  assertValidItemId(itemId);
  const { id, size, pivot, clips } = part;
  if (!Array.isArray(size) || size.length !== 2 || !size.every(n => Number.isInteger(n) && n >= 8 && n <= 128) ||
      !Array.isArray(pivot) || pivot.length !== 2 || !pivot.every((n, i) => Number.isFinite(n) && n >= 0 && n <= size[i])) {
    throw new Error("Invalid part size or pivot.");
  }
  const declaration = {
    id, atlas: `parts/${id}.png`, anm2: `parts/${id}.anm2`, clips: clips.map(clip => clip.id),
  };
  getDeclaredEffectAssetPaths({ parts: [declaration] });
  const [cellWidth, cellHeight] = size;
  const inputs = [];
  const animations = clips.map(clip => {
    const images = frames?.[clip.id];
    if (typeof clip.loop !== "boolean" || !Array.isArray(clip.frames) || !clip.frames.length ||
        clip.frames.length > 32 || !Array.isArray(images) || images.length !== clip.frames.length) {
      throw new Error(`Invalid clip or frame count for ${id}.${clip.id}.`);
    }
    const track = clip.frames.map(({ ref, delay }, i) => {
      if (!Number.isInteger(ref) || ref < 0 || ref > 31 || !Number.isInteger(delay) || delay < 1 || delay > 300 ||
          !Buffer.isBuffer(images[i])) throw new Error(`Invalid frame ${i} for ${id}.${clip.id}.`);
      // The editor has already resolved refs. Repeated refs still occupy distinct timeline cells.
      const index = inputs.length;
      inputs.push(images[i]);
      return { index, delay };
    });
    return { name: clip.id, loop: clip.loop, frames: track };
  });
  const columns = Math.min(inputs.length, Math.floor(1024 / cellWidth));
  const width = columns * cellWidth;
  const height = Math.ceil(inputs.length / columns) * cellHeight;
  if (height > 1024) throw new Error(`Part ${id} exceeds the 1024x1024 atlas limit.`);
  const cells = [];
  const pixels = Buffer.alloc(width * height * 4);
  for (const [index, input] of inputs.entries()) {
    const image = sharp(input, { limitInputPixels: 128 * 128 });
    const meta = await image.metadata();
    if (meta.format !== "png" || meta.width !== cellWidth || meta.height !== cellHeight) {
      throw new Error(`Expected a ${cellWidth}x${cellHeight} PNG for ${id} frame ${index}.`);
    }
    const data = await image.ensureAlpha().raw().toBuffer();
    const x = (index % columns) * cellWidth;
    const y = Math.floor(index / columns) * cellHeight;
    cells.push({ x, y });
    const stride = cellWidth * 4;
    for (let row = 0; row < cellHeight; row++) {
      data.copy(pixels, ((y + row) * width + x) * 4, row * stride, (row + 1) * stride);
    }
  }
  const png = await sharp(pixels, { raw: { width, height, channels: 4 } }).png(DETERMINISTIC_PNG_OPTIONS).toBuffer();
  const xml = buildAnm2({
    cellWidth, cellHeight, pivotX: pivot[0], pivotY: pivot[1], fps: 30,
    defaultAnimation: clips[0].id, animations,
  }, id, cells);
  return { declaration, extraFiles: { [declaration.atlas]: png, [declaration.anm2]: xml } };
}
