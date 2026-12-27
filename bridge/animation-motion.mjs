import sharp from "sharp";

const tau = 2 * Math.PI;
const size = 128;

// Sample the original on every tick. Padding leaves room for the burst and
// squash/stretch, and a fixed canvas keeps the pivot stationary across frames.
export async function animateSprite(basePng, { assetClass, count, clip }) {
  if (!["tear", "projectile", "placed_object", "effect"].includes(assetClass)
      || !Number.isInteger(count) || count < 2 || count > 24) {
    throw new Error("Unsupported animation class or frame count.");
  }
  const source = await sharp(basePng, { limitInputPixels: 4096 ** 2 })
    .toColourspace("srgb").ensureAlpha().png().toBuffer();
  const { data, info } = await sharp(source)
    .trim({ background: "#00000000", threshold: 1 })
    .resize(96, 96, { fit: "contain", background: "#00000000", kernel: "nearest" })
    .raw().toBuffer({ resolveWithObject: true });
  if (info.channels !== 4 || !data.some((v, i) => i % 4 === 3 && v)) {
    throw new Error("Animation source has no visible pixels.");
  }
  const burst = assetClass === "effect";
  const placed = assetClass === "placed_object";
  const armed = clip === "Arm";
  const frames = [];
  for (let frame = 0; frame < count; frame++) {
    const t = frame / (burst ? count - 1 : count);
    const phase = tau * t;
    const pulse = Math.sin(phase);
    const scale = burst ? 0.32 + 0.95 * (1 - (1 - t) ** 2) : 1;
    const stretch = placed ? 0.035 : 0.095;
    const sx = scale * (1 + stretch * pulse);
    const sy = scale * (1 - stretch * pulse);
    const alpha = burst ? 1 - 0.88 * t ** 2 : 1;
    const pixels = Buffer.alloc(size * size * 4);
    for (let y = 0; y < size; y++) {
      const dy = (y + 0.5 - size / 2) / sy;
      const ripple = placed ? 2.2 * Math.sin(phase + dy / 11) : 0;
      for (let x = 0; x < size; x++) {
        const dx = (x + 0.5 - size / 2) / sx + ripple;
        const u = Math.floor(48 + dx);
        const v = Math.floor(48 + dy);
        if (u < 0 || u >= 96 || v < 0 || v >= 96) continue;
        const src = (v * 96 + u) * 4;
        if (!data[src + 3]) continue;
        const dst = (y * size + x) * 4;
        // A moving reflection gives even a uniformly coloured drop a readable cycle.
        const light = placed
          ? Math.cos(phase - Math.hypot(dx, dy * 1.6) / 5)
          : Math.cos(phase - (dx + dy) / 14);
        const shine = Math.max(0, light) ** 4 * (armed ? 0.52 : 0.28);
        for (let c = 0; c < 3; c++) {
          const value = data[src + c];
          pixels[dst + c] = Math.round(value + (255 - value) * shine);
        }
        pixels[dst + 3] = Math.round(data[src + 3] * alpha);
      }
    }
    frames.push(await sharp(pixels, { raw: { width: size, height: size, channels: 4 } }).png().toBuffer());
  }
  return frames;
}

// Keep the guide silhouette and opacity. Denoising should only add surface detail.
export async function refineFrames(frames, generate, request) {
  const result = [];
  for (const frame of frames) {
    const { width, height } = await sharp(frame).metadata();
    const mask = await sharp(frame).extractChannel("alpha").raw().toBuffer();
    const guide = await sharp(frame).removeAlpha()
      .resize(512, 512, { kernel: "nearest" }).png().toBuffer();
    const rendered = await generate({ ...request, guide });
    const rgb = await sharp(rendered, { limitInputPixels: 4096 ** 2 })
      .toColourspace("srgb").removeAlpha().resize(width, height, { kernel: "nearest" })
      .raw().toBuffer();
    result.push(await sharp(rgb, { raw: { width, height, channels: 3 } })
      .joinChannel(mask, { raw: { width, height, channels: 1 } }).png().toBuffer());
  }
  return result;
}
