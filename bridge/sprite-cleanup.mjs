import sharp from "sharp";
import {
  DETERMINISTIC_PNG_OPTIONS, removeKeyableBackgroundRaw, WorkbenchArtError,
} from "./workbench-art.mjs";

export class SpriteQualityError extends WorkbenchArtError {
  constructor(reason, code = "POOR_PART_SPRITE") {
    super(code, reason);
  }
}

// Eight-connected pixels keep diagonal outlines together. Only bursts may
// contain independent particles, and even these should be larger than specks.
function isolate({ data, width, height }, burst) {
  const area = width * height;
  const labels = new Uint32Array(area);
  const queue = new Uint32Array(area);
  const sizes = [0];
  let largest = 0;
  for (let start = 0; start < area; start++) {
    if (labels[start] || !data[start * 4 + 3]) continue;
    const label = sizes.length;
    labels[start] = label;
    queue[0] = start;
    let count = 1;
    for (let head = 0; head < count; head++) {
      const i = queue[head], x = i % width;
      for (let row = i - width; row <= i + width; row += width) {
        if (row < 0 || row >= area) continue;
        for (let j = row - Number(x > 0); j <= row + Number(x < width - 1); j++) {
          if (labels[j] || !data[j * 4 + 3]) continue;
          labels[j] = label;
          queue[count++] = j;
        }
      }
    }
    sizes.push(count);
    if (count > sizes[largest]) largest = label;
  }
  if (!largest) throw new SpriteQualityError("No subject after background removal.", "EMPTY_PART_SPRITE");
  if (!burst && sizes[largest] * 2 < sizes.reduce((sum, n) => sum + n, 0)) {
    throw new SpriteQualityError("Expected one subject, received multiple disconnected shapes.");
  }
  const minimum = Math.max(2, sizes[largest] * 0.01);
  let left = width, right = 0, top = height, bottom = 0, count = 0;
  for (let i = 0; i < area; i++) {
    const label = labels[i];
    if (!label) continue;
    if (label !== largest && (!burst || sizes[label] < minimum)) {
      data.fill(0, i * 4, i * 4 + 4);
      continue;
    }
    const x = i % width, y = Math.floor(i / width);
    left = Math.min(left, x);
    right = Math.max(right, x);
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
    count++;
  }
  if (!left || !top || right === width - 1 || bottom === height - 1) {
    throw new SpriteQualityError("Subject touches the frame or the background is uneven.");
  }
  if (count < Math.max(4, area * (burst ? 0.002 : 0.01))) {
    throw new SpriteQualityError("Subject occupies too little of the image.");
  }
  return { left, top, width: right - left + 1, height: bottom - top + 1 };
}

function nearestColor(pixels, offset, colors) {
  let best, distance = Infinity;
  for (const rgb of colors) {
    const d = (pixels[offset] - rgb[0]) ** 2 + (pixels[offset + 1] - rgb[1]) ** 2 +
      (pixels[offset + 2] - rgb[2]) ** 2;
    if (d < distance) {
      best = rgb;
      distance = d;
    }
  }
  return best;
}

export async function cleanSprite(source, { size: [width, height], palette, role, circle, id }) {
  // Bound connected-component work even for high-resolution provider output.
  const image = sharp(source, { limitInputPixels: 4096 ** 2 });
  const meta = await image.metadata();
  if (Math.max(meta.width, meta.height) > 512) {
    source = await image.resize(512, 512, { fit: "inside" }).png().toBuffer();
  }
  const keyed = await removeKeyableBackgroundRaw(source, { alphaThreshold: 128 });
  const burst = role === "burst";
  const bounds = isolate(keyed, burst);
  const margin = id === "icon" ? 2 : 1;
  const diameter = Math.min(width, height) - 2 * margin;
  if (circle && Math.min(bounds.width, bounds.height) < Math.max(bounds.width, bounds.height) * 0.82) {
    throw new SpriteQualityError("Expected a round subject viewed straight on.");
  }
  const fitted = await sharp(keyed.data, { raw: { width: keyed.width, height: keyed.height, channels: 4 } })
    .extract(bounds)
    .resize(circle ? diameter : width - 2 * margin, circle ? diameter : height - 2 * margin, {
      fit: circle ? "fill" : "inside", kernel: "nearest",
    }).raw().toBuffer({ resolveWithObject: true });
  const colors = palette.map(hex => Buffer.from(hex.slice(1), "hex"));
  const brightness = rgb => rgb[0] * 3 + rgb[1] * 6 + rgb[2];
  const ink = colors.reduce((a, b) => brightness(a) <= brightness(b) ? a : b);
  const pixels = Buffer.alloc(width * height * 4);
  const { width: w, height: h } = fitted.info;
  const left = Math.floor((width - w) / 2), top = Math.floor((height - h) / 2);
  let visible = 0, mismatch = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const opaque = fitted.data[i + 3] >= 128;
      let outline = false;
      if (circle) {
        const depth = diameter / 2 - Math.hypot(x + 0.5 - w / 2, y + 0.5 - h / 2);
        const inside = depth >= 0;
        outline = depth < Math.max(1, Math.round(diameter / 32));
        if (inside !== opaque) mismatch++;
        if (!inside) continue;
      } else if (!opaque) continue;
      const out = ((top + y) * width + left + x) * 4;
      pixels.set(opaque && !outline ? nearestColor(fitted.data, i, colors) : ink, out);
      pixels[out + 3] = 255;
      visible++;
    }
  }
  if (mismatch > diameter ** 2 * 0.16) {
    throw new SpriteQualityError("Silhouette is not a solid circle.");
  }
  if (visible < diameter ** 2 * (burst ? 0.025 : 0.08)) {
    throw new SpriteQualityError("Too few visible pixels after fitting.");
  }
  return sharp(pixels, { raw: { width, height, channels: 4 } }).png(DETERMINISTIC_PNG_OPTIONS).toBuffer();
}
